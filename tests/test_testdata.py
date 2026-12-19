# 100件のテストデータを本番のアプリに入れる機能（v1.12.0）の確認
#   - 本番の売上・よく使う商品・イベントがある状態で、設定の「100件のテストデータを入れる」→ 100件が【テスト】付きで入り、本番は残る
#   - 「正しい数字」の表がすべて一致、月の欄に出るはずの数字が画面の月の欄と同じ
#   - 売上履歴・イベント別・ネット別に【テスト】のイベント・ネットが出る
#   - 書き出し画面でテストの入った日はチェックが外れ、お知らせが出る
#   - 「テストデータを消す」で、テストの分だけが消え、本番は残る
# 使い方: python3 test_testdata.py http://127.0.0.1:8766/ <スクリーンショットの保存先>
import json, re, sys
from pathlib import Path
from playwright.sync_api import sync_playwright

BASE = sys.argv[1].rstrip("/") + "/"
SHOTS = Path(sys.argv[2]); SHOTS.mkdir(parents=True, exist_ok=True)
DATA = json.loads((Path(__file__).resolve().parent.parent / "repo/regi-app/tests/bulk-test-100.json").read_text()) if False else json.loads(Path("/home/claude/repo/regi-app/tests/bulk-test-100.json").read_text())
EXP = DATA["expected"]
errors = []
def check(cond, msg):
    print(("OK  " if cond else "NG  ") + msg)
    if not cond: errors.append(msg)
def yen(n): return f"¥{n:,}"

def run(p, name, viewport, mobile):
    b = p.chromium.launch()
    ctx = b.new_context(viewport=viewport, device_scale_factor=2 if mobile else 1, is_mobile=mobile, has_touch=mobile, locale="ja-JP", timezone_id="Asia/Tokyo", service_workers="block")
    ctx.add_init_script("Object.defineProperty(navigator, 'standalone', { get: () => true })")
    page = ctx.new_page(); pageerr, dialogs = [], []
    page.on("pageerror", lambda e: pageerr.append(str(e)))
    page.on("dialog", lambda d: (dialogs.append(d.message), d.accept()))
    page.goto(BASE); page.wait_for_selector("#keypad-price button")
    ls = lambda k: page.evaluate(f"JSON.parse(localStorage.getItem('{k}') || 'null')")
    sales = lambda: page.evaluate("async () => (await (await import('./js/db.js')).db.getAllSales())")

    # 本番の売上・よく使う商品・イベントを先に作っておく
    page.click("#tabbar [data-tab=settings]")
    page.fill("#preset-name", "本番の品"); page.fill("#preset-price", "500"); page.click("#btn-add-preset")
    page.click("#tabbar [data-tab=register]")
    page.click("#btn-event"); page.fill("#event-new-name", "本番のイベント"); page.click("#btn-event-add")
    page.click("#btn-event"); page.click("#event-none [data-pick='']")
    page.locator(".preset-btn", has_text="本番の品").click()
    page.click("#btn-checkout"); page.click("[data-quick='exact']"); page.click("#btn-confirm"); page.wait_for_selector("#checkout-done:not([hidden])"); page.click("#btn-next")
    real = sales()
    check(len(real) == 1, f"{name}: 本番の会計 1件")

    # テストデータを入れる
    page.click("#tabbar [data-tab=settings]")
    check("入っていません" in page.inner_text("#test-data-status") and page.is_hidden("#btn-test-remove"), f"{name}: はじめはテストデータなし")
    page.click("#btn-test-load"); page.wait_for_timeout(1500)
    check(any("本番のデータに入れます" in d and "freee用CSVには入れないでください" in d for d in dialogs), f"{name}: 入れる前に確認（本番に入る・freeeに入れない）")
    all_s = sales()
    tests = [s for s in all_s if s["id"].startswith("test-")]
    check(len(all_s) == 101 and len(tests) == 100 and all(s.get("test") is True for s in tests), f"{name}: テストの会計100件が入り、本番の1件も残る")
    check(all(all(l["name"].startswith("【テスト】") for l in s["lines"]) for s in tests) and all(s["event"]["name"].startswith("【テスト】") for s in tests if s.get("event")),
          f"{name}: 商品名・イベント名・ネット名に【テスト】")
    evs = ls("regi.events"); pre = ls("regi.presets"); cats = ls("regi.categories")
    check("本番のイベント" in [e["name"] for e in evs] and sum(e["id"].startswith("test-") for e in evs) == 6, f"{name}: イベント・ネットの一覧は本番に足される（本番のイベントも残る）")
    check(pre[0]["name"] == "本番の品" and sum(x["id"].startswith("test-") for x in pre) == 6, f"{name}: よく使う商品は本番のあとにテストの6点を足す")
    check(len(cats) == 2 and all(c["name"].startswith("【テスト】") for c in cats), f"{name}: テストのカテゴリーを足す")
    st = page.inner_text("#test-data-status")
    check("100件" in st and yen(EXP["total"]) in st and page.is_visible("#btn-test-remove") and page.is_hidden("#btn-test-load"), f"{name}: 「入っています 100件 {yen(EXP['total'])}」と出る")
    marks = page.eval_on_selector_all("#test-data-expected .test-table td.mark", "els => els.map(e => e.textContent.trim())")
    check(len(marks) >= 15 and all(m == "✓ 一致" for m in marks), f"{name}: 正しい数字と今のアプリがすべて一致（{len(marks)}項目）")
    page.screenshot(path=str(SHOTS / f"{name}_settings_test.png"), full_page=True)
    # 月の欄：表の「画面に出る月の売上」と、売上履歴の月の欄
    want = page.eval_on_selector_all("#test-data-expected .test-table:last-of-type tbody tr", "els => els.map(e => [e.querySelector('th').textContent, e.querySelector('td:last-child b').textContent])")
    page.click("#tabbar [data-tab=history]")
    ok = True
    for i, (label, amt) in enumerate(sorted(want, reverse=True)):
        if i: page.click("#btn-month-prev"); page.wait_for_timeout(250)
        if page.inner_text("#month-label") != label or amt not in page.inner_text("#month-body"): ok = False; print("   ", label, amt, page.inner_text("#month-label"))
    check(ok and len(want) == 2, f"{name}: 売上履歴の月の欄が、表の「画面に出る月の売上」と同じ（{want}）")
    page.click("#btn-month-now")
    page.click("#history-view [data-view=event]")
    ev_items = page.eval_on_selector_all("#day-list [data-event] .date", "els => els.map(e => e.textContent)")
    check(sum(n.startswith("【テスト】") for n in ev_items) == 3 and "本番のイベント" in ev_items, f"{name}: イベント別に【テスト】のイベント3つと本番のイベント")
    page.click("#history-view [data-view=net]")
    check(page.locator("#day-list [data-event]").count() == 3, f"{name}: ネット別に【テスト】のネット3つ")
    page.click("#history-view [data-view=day]")
    page.screenshot(path=str(SHOTS / f"{name}_history_test.png"), full_page=True)

    # 書き出し
    page.click("#tabbar [data-tab=export]")
    rows = page.eval_on_selector_all("#pending-days li", "els => els.map(e => [e.querySelector('input').checked, !!e.querySelector('.badge.test')])")
    check(rows and all(not c for c, t in rows if t), f"{name}: 書き出し画面でテストの入った日はチェックが外れている（{sum(t for c, t in rows)}日）")
    check(page.is_visible("#pending-test-warn") and "freee には取り込まないでください" in page.inner_text("#pending-test-warn"), f"{name}: テストの入った日のお知らせ")
    page.screenshot(path=str(SHOTS / f"{name}_export_test.png"), full_page=True)
    check(page.evaluate("document.documentElement.scrollWidth") <= viewport["width"], f"{name}: 横にはみ出さない")

    # 消す
    page.click("#tabbar [data-tab=settings]")
    page.click("#btn-test-remove"); page.wait_for_timeout(800)
    left = sales()
    check(len(left) == 1 and left[0]["id"] == real[0]["id"], f"{name}: テストデータを消すと、本番の会計だけが残る")
    check([e["name"] for e in ls("regi.events")] == ["本番のイベント"] and [x["name"] for x in ls("regi.presets")] == ["本番の品"] and ls("regi.categories") == [],
          f"{name}: テストのイベント・ネット・よく使う商品・カテゴリーも消え、本番は残る")
    check("入っていません" in page.inner_text("#test-data-status") and page.is_visible("#btn-test-load"), f"{name}: 消したあとは「入っていません」")
    check(not pageerr, f"{name}: ページのエラーなし {pageerr}")
    b.close()

with sync_playwright() as p:
    run(p, "ipad", {"width": 1180, "height": 820}, False)
    run(p, "iphone", {"width": 375, "height": 812}, True)

print("\n結果:", "すべてOK" if not errors else f"NG {len(errors)}件")
sys.exit(1 if errors else 0)
