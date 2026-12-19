# 店舗・イベント・ネットの売上を約100件、画面の操作で入れて、集計に食い違いがないかを確かめる（2026-12-20）
#   準備：カテゴリーとテスト商品（よく使う商品）を設定画面で作る／イベント3つ・ネット3つを作る
#   売上：レジ（お預かり・お釣りあり）と売上入力（過去の日付）で、店舗40・イベント35・ネット25件
#   確認：保存された会計、売上履歴（日付別・月の欄・カレンダー・曜日ごと・内訳・イベント別・ネット別）、
#         グラフ、freee用CSV、明細CSV、付け替え・取消・名前変更・削除、バックアップから復元、iPhoneの画面
# 使い方: python3 test_bulk.py http://127.0.0.1:8766/ <スクリーンショットの保存先>
#         （環境変数 SEED で売上の並びを変えられる。BULK_OUT に、100件を入れた直後のデータ bulk-test-100.json を書き出す）
# このテストとテストデータは、吉武さんから消す指示があるまで残す（2026-12-20）
import csv, io, json, os, random, re, sys, time
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from playwright.sync_api import sync_playwright

BASE = sys.argv[1].rstrip("/") + "/"
SHOTS = Path(sys.argv[2]); SHOTS.mkdir(parents=True, exist_ok=True)
errors = []
def check(cond, msg):
    print(("OK  " if cond else "NG  ") + msg)
    if not cond: errors.append(msg)
def yen(n): return f"¥{n:,}"

JST = timezone(timedelta(hours=9))
TODAY = datetime.now(JST).date()
rnd = random.Random(int(os.environ.get("SEED", "20261220")))  # 別の並びでも試せるように

# ── テスト商品とカテゴリー ──
CATS = {"雑貨": ["アクセサリー", "布小物"], "食品": ["焼き菓子"]}
PRODUCTS = [  # 品名, 税込, 税率, 大, 中
    ("ピアス", 1800, 10, "雑貨", "アクセサリー"),
    ("ブローチ", 2400, 10, "雑貨", "アクセサリー"),
    ("がま口ポーチ", 1500, 10, "雑貨", "布小物"),
    ("ハンカチ", 800, 10, "雑貨", "布小物"),
    ("クッキー", 450, 8, "食品", "焼き菓子"),
    ("マフィン", 380, 8, "食品", "焼き菓子"),
]
MANUAL = [  # 手で入れる商品：品名, 税率, 大, 中（未分類あり）
    ("オーダー品", 10, "雑貨", "アクセサリー"), ("ラッピング", 10, "", ""), ("ジャム", 8, "食品", "焼き菓子"), ("送料", 10, "", ""),
]
E_DAYS = [TODAY - timedelta(days=14), TODAY - timedelta(days=7), TODAY]
EVENTS = [f"冬マルシェ {E_DAYS[0].month}/{E_DAYS[0].day}", f"クリスマス市 {E_DAYS[1].month}/{E_DAYS[1].day}", f"年末フェア {E_DAYS[2].month}/{E_DAYS[2].day}"]
NETS = ["minne", "Creema", "BASE"]

def make_lines():
    lines = []
    for _ in range(rnd.choice([1, 1, 2, 2, 3])):
        if rnd.random() < 0.7:
            n, p, r, ma, mi = rnd.choice(PRODUCTS)
            q = rnd.choice([1, 1, 1, 2, 3])
            same = [l for l in lines if l["name"] == n and l["preset"]]
            if same: same[0]["qty"] += q; continue
            lines.append({"name": n, "price": p, "qty": q, "rate": r, "major": ma, "minor": mi, "preset": True})
        else:
            n, r, ma, mi = rnd.choice(MANUAL)
            if any(l["name"] == n for l in lines): continue
            lines.append({"name": n, "price": rnd.randrange(100, 5001, 10), "qty": rnd.choice([1, 1, 2]), "rate": r, "major": ma, "minor": mi, "preset": False})
    return lines

def past_day(max_back=50):
    return TODAY - timedelta(days=rnd.randint(1, max_back))

# ── 売上の計画（約100件） ──
PLAN = []
for _ in range(20): PLAN.append({"mode": "register", "day": TODAY, "kind": "store", "ch": ""})
for _ in range(20): PLAN.append({"mode": "entry", "day": past_day(), "kind": "store", "ch": ""})
for i, n in zip(range(3), [12, 12, 11]):
    for _ in range(n):
        PLAN.append({"mode": "register" if i == 2 else "entry", "day": E_DAYS[i], "kind": "event", "ch": EVENTS[i]})
for name, n in zip(NETS, [10, 8, 7]):
    for _ in range(n): PLAN.append({"mode": "entry", "day": past_day(), "kind": "net", "ch": name})
for s in PLAN:
    s["lines"] = make_lines()
    s["total"] = sum(l["price"] * l["qty"] for l in s["lines"])
    if s["mode"] == "register":
        s["received"] = rnd.choice([s["total"], -(-s["total"] // 1000) * 1000, -(-s["total"] // 5000) * 5000, 10000 if s["total"] <= 10000 else s["total"]])
# 入れる順：チャネルを切り替える回数を減らすため、モード・チャネルごとにまとめる（それ以外は並び替えない）
PLAN.sort(key=lambda s: (s["mode"], s["kind"], s["ch"]))
print(f"売上の計画 {len(PLAN)}件（店舗 {sum(s['kind'] == 'store' for s in PLAN)}・イベント {sum(s['kind'] == 'event' for s in PLAN)}・ネット {sum(s['kind'] == 'net' for s in PLAN)}）"
      f" 合計 {yen(sum(s['total'] for s in PLAN))}")

with sync_playwright() as p:
    browser = p.chromium.launch()
    ctx = browser.new_context(viewport={"width": 1180, "height": 820}, locale="ja-JP", timezone_id="Asia/Tokyo", service_workers="block")
    ctx.add_init_script("Object.defineProperty(navigator, 'standalone', { get: () => true })")
    page = ctx.new_page()
    pageerr = []
    page.on("pageerror", lambda e: pageerr.append(str(e)))
    prompt = {"v": None}
    page.on("dialog", lambda d: d.accept(prompt["v"]) if d.type == "prompt" else d.accept())
    page.goto(BASE); page.wait_for_selector("#keypad-price button")
    ls = lambda k: page.evaluate(f"JSON.parse(localStorage.getItem('{k}') || 'null')")
    get_sales = lambda: page.evaluate("async () => (await (await import('./js/db.js')).db.getAllSales())")

    # ── 準備：カテゴリー・テスト商品 ──
    page.click("#tabbar [data-tab=settings]")
    for major, minors in CATS.items():
        page.fill("#new-major", major); page.click("#btn-add-major")
        box = page.locator(".cat-major", has_text=major).first
        for mi in minors:
            box.locator(".cat-add-minor input").fill(mi); box.locator(".cat-add-minor button").click()
    for n, pr, r, ma, mi in PRODUCTS:
        page.fill("#preset-name", n); page.fill("#preset-price", str(pr)); page.select_option("#preset-tax", str(r))
        page.select_option("#preset-major", label=ma); page.select_option("#preset-minor", label=mi)
        page.click("#btn-add-preset")
    check(len(ls("regi.presets") or []) == len(PRODUCTS) and len(ls("regi.categories") or []) == 2, f"テスト商品 {len(PRODUCTS)}点・カテゴリーを作成")

    # ── 準備：イベント3つ・ネット3つ ──
    page.click("#tabbar [data-tab=register]")
    for n in EVENTS:
        page.click("#btn-event"); page.fill("#event-new-name", n); page.click("#btn-event-add"); page.wait_for_timeout(100)
    for n in NETS:
        page.click("#btn-event"); page.fill("#net-new-name", n); page.click("#btn-net-add"); page.wait_for_timeout(100)
    evs = ls("regi.events")
    check(sorted(e["name"] for e in evs if e.get("kind") != "net") == sorted(EVENTS) and sorted(e["name"] for e in evs if e.get("kind") == "net") == sorted(NETS),
          "イベント3つ・ネット3つを作成")
    page.click("#btn-event"); page.click("#event-none [data-pick='']")

    # ── 売上を入れる ──
    cur_mode, cur_ch = "register", ""
    def set_mode(m):
        global cur_mode
        if m != cur_mode:
            page.evaluate(f"localStorage.setItem('regi.mode', '{m}')"); page.reload(); page.wait_for_selector("#keypad-price button")
            cur_mode = m
    def set_channel(kind, name):
        global cur_ch
        key = f"{kind}:{name}"
        if key == cur_ch: return
        page.click("#btn-event")
        if kind == "store": page.click("#event-none [data-pick='']")
        else: page.locator(f"#{'net' if kind == 'net' else 'event'}-list .event-pick", has_text=name).first.click()
        page.wait_for_timeout(80)
        cur_ch = key
    def key(pad, digits):
        for ch in re.findall(r"00|\d", digits): page.click(f"#{pad} button[data-key='{ch}']")

    cart_ng = 0
    t0 = time.time()
    for i, s in enumerate(PLAN):
        set_mode(s["mode"])
        set_channel(s["kind"], s["ch"])
        if s["mode"] == "entry":
            page.fill("#entry-date", s["day"].isoformat()); page.dispatch_event("#entry-date", "change")
        for l in s["lines"]:
            if l["preset"]:
                for _ in range(l["qty"]): page.locator(".preset-btn", has_text=l["name"]).first.click()
            else:
                page.select_option("#in-major", label=l["major"] or "未分類")
                if l["major"]: page.select_option("#in-minor", label=l["minor"])
                page.fill("#in-name", l["name"])
                key("keypad-price", str(l["price"]))
                for _ in range(l["qty"] - 1): page.click("[data-act='qty-inc']")
                page.click(f"#tax-seg [data-rate='{l['rate']}']")
                page.click("#btn-add")
        if page.inner_text("#cart-total") != yen(s["total"]):
            cart_ng += 1; print(f"   カート不一致 {i}: {page.inner_text('#cart-total')} 予定 {yen(s['total'])}")
        if s["mode"] == "entry":
            page.click("#btn-checkout"); page.wait_for_timeout(150)
        else:
            page.click("#btn-checkout")
            if s["received"] == s["total"]: page.click("[data-quick='exact']")
            else: key("keypad-received", str(s["received"]))
            page.click("#btn-confirm"); page.wait_for_selector("#checkout-done:not([hidden])")
            if page.inner_text("#done-change") != yen(s["received"] - s["total"]): print(f"   お釣りの表示不一致 {i}")
            page.click("#btn-next")
    print(f"   入力 {len(PLAN)}件 {time.time() - t0:.0f}秒")
    check(cart_ng == 0, f"カートの合計がすべて予定どおり（不一致 {cart_ng}件）")
    set_channel("store", "")
    set_mode("register")

    # ── 保存された会計 ──
    sales = get_sales()
    check(len(sales) == len(PLAN), f"会計が {len(PLAN)}件保存されている（{len(sales)}件）")
    # 予定と1件ずつ対応させる（日付・チャネル・行の内容で）
    def sig_plan(s): return (s["day"].isoformat(), s["kind"], s["ch"], tuple(sorted((l["name"], l["price"], l["qty"], l["rate"], l["major"], l["minor"]) for l in s["lines"])))
    def sig_sale(x):
        kind = "store" if not x.get("event") else ("net" if x["event"].get("kind") == "net" else "event")
        return (x["dayKey"], kind, x["event"]["name"] if x.get("event") else "",
                tuple(sorted((l["name"], l["unitPrice"], l["quantity"], l["taxRate"], l.get("majorName", ""), l.get("minorName", "")) for l in x["lines"])))
    a = sorted(map(sig_plan, PLAN)); b = sorted(map(sig_sale, sales))
    diff = [x for x in a if x not in b]
    check(a == b, f"会計の日付・店舗/イベント/ネット・商品・単価・数量・税率・カテゴリーが予定とすべて一致（違い {len(diff)}件）")
    for d in diff[:3]: print("   予定にあって保存にない:", d)
    check(all(x["total"] == sum(l["unitPrice"] * l["quantity"] for l in x["lines"]) for x in sales), "各会計の合計 = 行の合計")
    reg = [x for x in sales if x.get("mode") != "entry"]
    check(len(reg) == sum(s["mode"] == "register" for s in PLAN) and all(x["change"] == x["received"] - x["total"] and x["received"] >= x["total"] for x in reg),
          f"レジの会計 {len(reg)}件：お釣り = お預かり − 合計")
    check(sorted(x["received"] for x in reg) == sorted(s["received"] for s in PLAN if s["mode"] == "register"), "レジの会計のお預かりが予定どおり")

    # ── 期待値 ──
    def expect(plan):
        by_month = defaultdict(lambda: {"total": 0, "count": 0, "days": set(), "store": 0, "event": 0, "net": 0, "r10": 0, "r8": 0, "wd": defaultdict(int)})
        by_day = defaultdict(int); by_ch = defaultdict(lambda: [0, 0]); by_day_rate = defaultdict(int)
        for s in plan:
            m = by_month[s["day"].strftime("%Y-%m")]
            m["total"] += s["total"]; m["count"] += 1; m["days"].add(s["day"]); m[s["kind"]] += s["total"]; m["wd"][s["day"].weekday()] += s["total"]
            for l in s["lines"]:
                m["r10" if l["rate"] == 10 else "r8"] += l["price"] * l["qty"]
                by_day_rate[(s["day"].isoformat(), l["rate"])] += l["price"] * l["qty"]
            by_day[s["day"].isoformat()] += s["total"]
            if s["kind"] != "store": by_ch[(s["kind"], s["ch"])][0] += 1; by_ch[(s["kind"], s["ch"])][1] += s["total"]
        return by_month, by_day, by_ch, by_day_rate

    def verify_history(plan, tag):
        by_month, by_day, by_ch, _ = expect(plan)
        page.click("#tabbar [data-tab=history]"); page.click("#history-view [data-view=day]")
        page.click("#btn-month-now") if page.is_visible("#btn-month-now") else None
        months = sorted(by_month, reverse=True)
        ok_month = ok_cal = ok_list = ok_wd = True
        for k, ym in enumerate(months):
            if k: page.click("#btn-month-prev"); page.wait_for_timeout(250)
            m = by_month[ym]
            body = page.inner_text("#month-body")
            want = [yen(m["total"]), f"会計 {m['count']}件", f"売上のあった日 {len(m['days'])}日", f"10%対象 {yen(m['r10'])}",
                    f"店舗 {yen(m['store'])}", f"イベント {yen(m['event'])}", f"ネット {yen(m['net'])}"] + ([f"8%対象 {yen(m['r8'])}"] if m["r8"] else [])
            miss = [w for w in want if w not in body]
            if miss: ok_month = False; print(f"   {ym} 月の欄に無い: {miss}")
            cells = page.eval_on_selector_all("#month-calendar [data-cal-day]", "els => els.map(e => [e.dataset.calDay, e.getAttribute('aria-label')])")
            for dk, lab in cells:
                if yen(by_day[dk]) not in lab: ok_cal = False; print(f"   カレンダー {dk}: {lab} 予定 {yen(by_day[dk])}")
            if sorted(dk for dk, _ in cells) != sorted(d for d in by_day if d.startswith(ym)): ok_cal = False; print(f"   {ym} カレンダーの日が違う")
            wd = page.eval_on_selector_all("#month-calendar .cal-wd-total", "els => els.map(e => e.getAttribute('aria-label'))")
            got_wd = [int(re.search(r"¥([\d,]+)", t).group(1).replace(",", "")) for t in wd]
            if got_wd != [m["wd"][i] for i in range(7)]: ok_wd = False; print(f"   {ym} 曜日ごと {got_wd} 予定 {[m['wd'][i] for i in range(7)]}")
            items = page.eval_on_selector_all("#day-list [data-day]", "els => els.map(e => [e.dataset.day, e.querySelector('.amount').textContent])")
            for dk, amt in items:
                if amt != yen(by_day[dk]): ok_list = False; print(f"   日別 {dk}: {amt} 予定 {yen(by_day[dk])}")
        check(ok_month, f"{tag}: 月の欄（合計・件数・日数・税率別・店舗/イベント/ネットの内訳）が {len(months)}か月とも一致")
        check(ok_cal, f"{tag}: カレンダーの各日の売上が一致")
        check(ok_wd, f"{tag}: 曜日ごとの合計が一致")
        check(ok_list, f"{tag}: 日別の一覧の金額が一致")
        for kind, view in (("event", "event"), ("net", "net")):
            page.click(f"#history-view [data-view={view}]")
            got = page.eval_on_selector_all("#day-list [data-event]", "els => els.map(e => [e.querySelector('.date').textContent, e.querySelector('.amount').textContent, e.querySelector('.sub').textContent])")
            want = {n: v for (k, n), v in by_ch.items() if k == kind}
            ok = len(got) == len([1 for (k, n) in by_ch if k == kind]) or all(n not in want for n, _, _ in got)
            for n, amt, sub in got:
                w = want.get(n, [0, 0])
                if amt != yen(w[1]) or (w[0] and f"{w[0]}件" not in sub): ok = False; print(f"   {view} {n}: {amt} {sub} 予定 {w}")
            names = {n for n, _, _ in got}
            if not set(want) <= names: ok = False; print(f"   {view} に無い: {set(want) - names}")
            other = {n for (k, n) in by_ch if k != kind}
            if names & other: ok = False; print(f"   {view} に別の種類が混ざる: {names & other}")
            check(ok, f"{tag}: {'イベント別' if kind == 'event' else 'ネット別'}の件数・合計が一致（{len(want)}つ）")
        page.click("#history-view [data-view=day]")

    verify_history(PLAN, "入力後")
    # 100件を入れた直後のデータをバックアップの形で残す（消す指示があるまで残す。2026-12-20）
    out_dir = Path(os.environ.get("BULK_OUT", "/tmp"))
    (out_dir / "bulk-test-100.json").write_text(page.evaluate("""async () => {
      const ex = await import('./js/export.js'); const { db } = await import('./js/db.js');
      return ex.buildBackup({ sales: await db.getAllSales(), exports: [], settings: JSON.parse(localStorage.getItem('regi.settings') || '{}'),
        presets: JSON.parse(localStorage.getItem('regi.presets')), categories: JSON.parse(localStorage.getItem('regi.categories')), events: JSON.parse(localStorage.getItem('regi.events')) });
    }"""))
    page.screenshot(path=str(SHOTS / "bulk_history_ipad.png"), full_page=True)

    # ── グラフ ──
    page.click("#tabbar [data-tab=graph]")
    first = min(s["day"] for s in PLAN).isoformat()
    page.fill("#graph-from", first); page.dispatch_event("#graph-from", "change")
    page.fill("#graph-to", TODAY.isoformat()); page.dispatch_event("#graph-to", "change")
    page.wait_for_timeout(300)
    gs = page.inner_text("#graph-summary")
    total_all = sum(s["total"] for s in PLAN)
    check(yen(total_all) in gs and f"会計 {len(PLAN)}件" in gs, f"グラフの期間合計が一致（{gs.strip()[:60]}）")
    maj = page.inner_text("#table-major")
    exp_maj = defaultdict(int)
    for s in PLAN:
        for l in s["lines"]: exp_maj[l["major"] or "未分類"] += l["price"] * l["qty"]
    check(all(yen(v) in maj for v in exp_maj.values()), f"グラフの大カテゴリー別の金額が一致（{dict(exp_maj)}）")

    # ── freee用CSV（日・税率ごと） ──
    _, by_day, _, by_day_rate = expect(PLAN)
    rows = page.evaluate("""async () => {
      const ex = await import('./js/export.js'); const { db } = await import('./js/db.js');
      const days = [...ex.summarizeByDay(await db.getAllSales()).values()];
      return days.map(d => [d.dayKey, d.total, d.byRate]);
    }""")
    ok = len(rows) == len(by_day) and all(t == by_day[d] and all(v == by_day_rate[(d, int(r))] for r, v in br.items() if v) for d, t, br in rows)
    check(ok, f"freee用の日・税率ごとの金額が一致（{len(rows)}日分）")
    freee_csv = page.evaluate("""async () => {
      const ex = await import('./js/export.js'); const { db } = await import('./js/db.js');
      const st = (await import('./js/settings.js')).loadSettings();
      return ex.buildFreeeCsv([...ex.summarizeByDay(await db.getAllSales()).values()], st);
    }""")
    fr = list(csv.reader(io.StringIO(freee_csv.lstrip("\ufeff"))))
    amt_col = next((i for i, h in enumerate(fr[0]) if "金額" in h), -1)
    fsum = sum(int(r[amt_col]) for r in fr[1:] if r[amt_col].strip()) if amt_col >= 0 else -1
    check(fsum == total_all, f"freee用CSVの金額の合計 {yen(fsum)} = 売上合計 {yen(total_all)}")

    # ── 明細CSV ──
    det = page.evaluate("""async () => {
      const ex = await import('./js/export.js'); const { db } = await import('./js/db.js');
      return ex.buildDetailCsv(await db.getAllSales(), JSON.parse(localStorage.getItem('regi.events')));
    }""")
    dr = list(csv.reader(io.StringIO(det.lstrip("\ufeff"))))
    h = dr[0]
    n_lines = sum(len(s["lines"]) for s in PLAN)
    sub_sum = sum(int(r[h.index("小計")]) for r in dr[1:])
    ch_count = defaultdict(int)
    for r in dr[1:]: ch_count[r[h.index("販売先")]] += 1
    exp_cnt = defaultdict(int)
    for s in PLAN: exp_cnt[{"store": "店舗", "event": "イベント", "net": "ネット"}[s["kind"]]] += len(s["lines"])
    check(len(dr) - 1 == n_lines and sub_sum == total_all, f"明細CSV：{n_lines}行・小計の合計 {yen(sub_sum)}")
    check(dict(ch_count) == dict(exp_cnt), f"明細CSV：販売先ごとの行数が一致 {dict(ch_count)}")
    bad = [r for r in dr[1:] if (r[h.index("販売先")] == "イベント") != bool(r[h.index("イベント")]) or (r[h.index("販売先")] == "ネット") != bool(r[h.index("ネット")])]
    check(not bad, f"明細CSV：イベント・ネットの列が販売先と合う（食い違い {len(bad)}行）")

    # ── 付け替え・取消 ──
    def pick_sale(kind, ch=""):
        for s in PLAN:
            if s["kind"] == kind and s["ch"] == ch and not s.get("done"):
                for x in sales:
                    if sig_sale(x) == sig_plan(s) and not any(x["id"] == y.get("id") for y in PLAN if y.get("done")):
                        s["done"] = True; s["id"] = x["id"]; return s, x
        raise RuntimeError("見つからない")
    def retag(x, s, kind, name):
        page.click("#tabbar [data-tab=history]"); page.click("#history-view [data-view=day]")
        page.click("#btn-month-now") if page.is_visible("#btn-month-now") else None
        while not page.locator(f"#day-list [data-day='{x['dayKey']}']").count(): page.click("#btn-month-prev"); page.wait_for_timeout(200)
        page.click(f"#day-list [data-day='{x['dayKey']}']")
        page.click(f"#day-detail-body [data-sale-event='{x['id']}']")
        if kind == "store": page.click("#event-none [data-pick='']")
        else: page.locator(f"#{'net' if kind == 'net' else 'event'}-list .event-pick", has_text=name).first.click()
        page.wait_for_timeout(250)
        s["kind"], s["ch"] = kind, name
    s1, x1 = pick_sale("store"); retag(x1, s1, "event", EVENTS[1])
    s2, x2 = pick_sale("event", EVENTS[0]); retag(x2, s2, "net", NETS[2])
    s3, x3 = pick_sale("net", NETS[0]); retag(x3, s3, "store", "")
    s4, x4 = pick_sale("net", NETS[1]); retag(x4, s4, "event", EVENTS[2])
    s5, x5 = pick_sale("event", EVENTS[2]); retag(x5, s5, "event", EVENTS[0])
    after = {x["id"]: x for x in get_sales()}
    ok = all((after[s["id"]].get("event") or {}).get("name", "") == s["ch"] and ((after[s["id"]].get("event") or {}).get("kind") == "net") == (s["kind"] == "net") for s in (s1, s2, s3, s4, s5))
    check(ok, "付け替え5件（店舗→イベント、イベント→ネット、ネット→店舗、ネット→イベント、イベント→別のイベント）が保存されている")
    # 取消2件
    for kind, ch in (("store", ""), ("net", NETS[2])):
        s, x = pick_sale(kind, ch)
        page.click("#tabbar [data-tab=history]"); page.click("#history-view [data-view=day]")
        page.click("#btn-month-now") if page.is_visible("#btn-month-now") else None
        while not page.locator(f"#day-list [data-day='{x['dayKey']}']").count(): page.click("#btn-month-prev"); page.wait_for_timeout(200)
        page.click(f"#day-list [data-day='{x['dayKey']}']")
        page.click(f"#day-detail-body [data-cancel='{x['id']}']"); page.wait_for_timeout(250)
        PLAN.remove(s)
    check(len(get_sales()) == len(PLAN), f"取消2件のあと {len(PLAN)}件")
    verify_history(PLAN, "付け替え・取消のあと")

    # ── 名前の変更・削除 ──
    page.click("#tabbar [data-tab=register]"); page.click("#btn-event")
    new_name = EVENTS[1] + "（改）"; prompt["v"] = new_name
    eid = next(e["id"] for e in ls("regi.events") if e["name"] == EVENTS[1])
    page.click(f"#event-list [data-rename='{eid}']"); page.wait_for_timeout(150)
    nid = next(e["id"] for e in ls("regi.events") if e["name"] == NETS[1])
    page.click(f"#net-list [data-remove='{nid}']"); page.wait_for_timeout(150)
    page.click("#btn-event-close")
    for s in PLAN:
        if s["ch"] == EVENTS[1]: s["ch"] = new_name
    page.click("#tabbar [data-tab=history]"); page.click("#history-view [data-view=event]")
    check(new_name in page.inner_text("#day-list") and EVENTS[1] + "\n" not in page.inner_text("#day-list"), "イベントの名前を変えると、前の会計も新しい名前で集計")
    page.click("#history-view [data-view=net]")
    left = [s for s in PLAN if s["ch"] == NETS[1]]
    t = page.inner_text("#day-list")
    check(("一覧から削除済み" in t and yen(sum(s["total"] for s in left)) in t) if left else NETS[1] not in t, f"売上のあるネットを削除しても、ネット別に残る（{len(left)}件）")

    # ── バックアップ → iPhone の画面で復元 ──
    backup = page.evaluate("""async () => {
      const ex = await import('./js/export.js'); const { db } = await import('./js/db.js');
      return ex.buildBackup({ sales: await db.getAllSales(), exports: [], settings: JSON.parse(localStorage.getItem('regi.settings') || '{}'),
        presets: JSON.parse(localStorage.getItem('regi.presets')), categories: JSON.parse(localStorage.getItem('regi.categories')), events: JSON.parse(localStorage.getItem('regi.events')) });
    }""")
    Path("/tmp/bulk_backup.json").write_text(backup)
    check(not pageerr, f"iPad：ページのエラーなし {pageerr}")
    ctx.close()

    ctx = browser.new_context(viewport={"width": 375, "height": 812}, device_scale_factor=2, is_mobile=True, has_touch=True, locale="ja-JP", timezone_id="Asia/Tokyo", service_workers="block")
    ctx.add_init_script("Object.defineProperty(navigator, 'standalone', { get: () => true })")
    page = ctx.new_page(); pageerr = []
    page.on("pageerror", lambda e: pageerr.append(str(e)))
    page.on("dialog", lambda d: d.accept())
    page.goto(BASE); page.wait_for_selector("#keypad-price button")
    page.click("#tabbar [data-tab=settings]")
    page.set_input_files("#in-restore", "/tmp/bulk_backup.json"); page.wait_for_timeout(1500)
    page.goto(BASE); page.wait_for_selector("#keypad-price button")
    ls = lambda k: page.evaluate(f"JSON.parse(localStorage.getItem('{k}') || 'null')")
    rs = page.evaluate("async () => (await (await import('./js/db.js')).db.getAllSales())")
    check(len(rs) == len(PLAN) and sum(x["total"] for x in rs) == sum(s["total"] for s in PLAN), f"iPhone：バックアップから {len(rs)}件を復元")
    check(len(ls("regi.events") or []) == 5 and len(ls("regi.presets") or []) == len(PRODUCTS), "iPhone：イベント・ネットの一覧とテスト商品も復元")
    t0 = time.time()
    verify_history(PLAN, "iPhone（復元後）")
    print(f"   iPhone の集計の確認 {time.time() - t0:.1f}秒")
    over = []
    for tab in ["register", "history", "graph", "expense", "export", "settings"]:
        page.click(f"#tabbar [data-tab={tab}]"); page.wait_for_timeout(200)
        if page.evaluate("document.documentElement.scrollWidth") > 375: over.append(tab)
    check(not over, f"iPhone：どの画面も横にはみ出さない {over}")
    page.click("#tabbar [data-tab=history]"); page.click("#history-view [data-view=day]")
    page.screenshot(path=str(SHOTS / "bulk_history_iphone.png"), full_page=True)
    check(not pageerr, f"iPhone：ページのエラーなし {pageerr}")
    browser.close()

print("\n結果:", "すべてOK" if not errors else f"NG {len(errors)}件")
sys.exit(1 if errors else 0)
