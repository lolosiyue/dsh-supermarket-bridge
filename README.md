# dsh-supermarket-bridge

這是 [Better Supermarket Together](https://github.com/lolosiyue/better-supermarket-together) 的 DeepSeek Harness 桌面插件。房主按 T 送出的訊息會進入綁定的對話，角色回覆、表情和派工指令會傳回遊戲。安裝插件前請先裝好 MOD。只需要點擊員工派工時，使用 MOD 即可。

MOD 內建本機 HTTP 用戶端。本插件在同一台電腦提供 HTTP 服務，透過 Harness 原生工具介面註冊 supermarket_* 工具。這條連線使用專用協定，無須設定 MCP 伺服器。

```
遊戲模組（BepInEx） ⇄ 127.0.0.1:18791（HTTP 長輪詢＋金鑰） ⇄ dsh-supermarket-bridge ⇄ 她在 DSH 的「超市」對話
```

## 0.6.1 繁體顯示

商品表沿用 MOD 繁中名稱，保留舊品名及英文查詢。傳回遊戲的同伴回覆會在本機轉換常用簡體字和超市用詞。保留玩家原話、記憶、指令及 Harness 內的原始回覆。字形有多種解讀時，少數用字仍可能需要按語境調整。字表取自 OpenCC，經篩選及調整，見 LICENSE-OpenCC.txt。

搭配 MOD 1.15.0，整理混架可按 F7 → 賣場規劃師 → 整理混架。只有房主能在遊戲內確認整批變更。

## 0.6.0 隨身手冊

搭配 MOD 1.14.0。更新後完整退出再開啟 DeepSeek Harness，沿用已綁定的超市對話。遊戲連線時，插件把簡短守則、本輪相關說明、當前商店相處摘要和可用的員工快照放進對話背景。T 訊息與已掛上插件的 Harness 對話均可使用。手冊不會寫入玩家原話、日記或記事。其他對話沒有這些內容。

|可以這樣問|插件準備的資料|
|---|---|
|「你現在在做什麼？」|本輪工作計畫、手上箱子、體力、進度與上次回報|
|「牛奶應該放哪？瓶裝水要留給生產部嗎？」|遊戲名稱、建議區域、架型、規劃架列、倉格和原料備份|
|「有標籤架和無標籤架怎麼分配？」|收貨、常備品、網購、生產、成品倉的分期建議|
|「怎麼讓你拿一箱跟著我？」|取箱、等待指示及按準星目標放貨的流程|
|「今天誰還缺貨？」|需要實際庫存時才提示用相符的遊戲工具查詢|

商品表在本機載入，共 333 款一般商品、45 款自製品及 6 種耗材。Plaza 全開藍圖含 66 座建議倉架，沒有讀取玩家存檔。可用中文、英文、商品編號（如 #1、#M29）、分區（如 F區）、規劃架號或格位（如 C01.1）查找。每輪至多提供 10 款符合的商品，重名時保留不同編號。商品位置、庫存、解鎖及需要處理的訂單以遊戲最新回報為準。藍圖不會自動改店或授權派工。

插件只在本機挑選說明，不另發模型請求。相同的四種 inspect 查詢各自在等待回覆時可合併，結果返回後即清除。寫入及派工不合併。超過 15 秒的員工快照不再列為即時資料，超過兩分鐘未收到遊戲更新會停止附加背景。換店、換綁定及結束回合會清理對應的臨時資料。工具權限沿用原設定。

維護時請同步更新 src/market-guide.js 的分類與規劃表、src/handbook.js 的說明和別名。執行 npm test 可驗證所有品名、編號及倉格。啟動後插件 status.json 的 handbook 欄位為 1 即表示已載入新版手冊。

## 重開遊戲

搭配 MOD 1.7.8 或更新版本。新連線先取得目前的訊息序號，再收取本次的回覆和派工。短暫斷線仍會從上次讀取的位置繼續。這不會清除已綁定對話、商店記事或好感。更新後請重新啟動 Harness 和遊戲。舊插件在佇列空白時可能要等一次長輪詢才能送出第一句。

## 遊戲對話用語

插件 0.3.2 會在已綁定的超市對話中要求使用自然的繁體中文，避免廣東話用語。這項指令適用於遊戲聊天、招呼、當面互動和工作回報。玩家原文和其他對話的角色設定保持原樣。更新插件後請重新啟動 DeepSeek Harness。

## 商店記事與好感

遊戲只送出商店識別碼、遊戲日和已觀察到的互動。已綁定的超市對話可用 supermarket_memory 查詢當前商店。可直接問「我們一起開了幾天店？現在好感多少？」。工具的 read 查詢好感與商店記事，history 每次讀取五筆舊記錄，diary 查詢舊日記及最近十四個遊戲日的統計。remember 和 forget 按完整文字新增或移除商店記事。工具只在商店連線期間開放，無法直接修改好感。

當面互動依商店和遊戲日記錄動作、時間、職務及是否履約。揮手 +1，道謝 +2，約定當下不加分，收工擊掌 +2，有赴約則該次共 +5。各動作每天只計一次。重開同一天可從插件恢復約定。對話能看到最近三天的摘要，diary 可查最近十四天。互動事件不計入聊天次數。

好感沿用新同事、熟悉的同事、朋友、好朋友及很親近五階，門檻依序為 0、100、300、600、850。新遊戲日 +5，當日首次聊天 +10，之後每次 +2，兩分鐘內回應迎接 +5，完成指定工作 +4，完成陪伴散步 +1。每天上限 60，總分上限 1000。讀取較早的遊戲日會保留進度，回到原進度後繼續計分。重送已確認事件不會重複加分。

資料按商店保存在 %USERPROFILE%/.dsh/plugin-data/dsh-supermarket-bridge/shops/。新對話、人格、日記由 dsh-agent-soul 管理。插件只在該超市對話提供相處摘要，保留 Soul 的全域關係設定。遊戲本機只管理員工、休息位置與行為設定。多人房預設會顯示 Harness 回覆，請留意私人內容。

舊版升級時先退出遊戲。在插件倉庫的根目錄執行下列命令，路徑換成實際位置。執行前須已安裝 Node.js。若檔案已搬移，重跑會跳過該商店。

~~~powershell
node src/migrate-shop.js "D:/SteamLibrary/steamapps/common/Supermarket Together/BepInEx/config/BetterSupermarketTogether.Companion"
~~~

搬移會先在插件資料目錄 backups/ 備份原檔，核對成功後再更新遊戲端設定。歷史對話不會被重新發送給模型。遇到不同版本的同名商店資料會停止，保留兩份原檔。更新後重新啟動 Harness 和遊戲。

## 會做什麼

| 方向 | 內容 |
|---|---|
| 遊戲 → DSH | 房主按 T 送出的普通訊息（無須加 @，明確 @ 其他玩家的訊息除外）（標記為真人訊息，會進記憶和日記） |
| 遊戲 → DSH | 遊戲事件：打烊、交代的工作完成、你回來了……（標記為 `supermarket-event`，不會當成你說的話；由她決定要不要說，不想說就回 `SKIP`） |
| 遊戲 → DSH | 每 5 秒的遊戲狀態，作為每輪的即時資訊附在她的對話裡（`context()`，不影響提示快取） |
| DSH → 遊戲 | 這個對話每一輪完成的回覆（包括她自己主動說的、你在 DSH 直接打字讓她回的） |
| DSH → 遊戲 | 心情（讀 `~/.dsh/agents/mood/global.json`）→ 遊戲裡的平時表情 |
| DSH → 遊戲 | `supermarket_*` 工具：看店、派她做事、指揮其他員工。全部在模組裡經過原本的檢查才執行 |

`supermarket_*` 工具只在綁定的超市對話裡**免批准**執行；在其他對話一律拒絕。

## 每店習慣（插件 0.5.0）

在已綁定的對話明確要求後，supermarket_memory 的 enable_habit 及 disable_habit 可分別設定 morning_tidy（開店前整理倉庫）、shift_alerts（值班提醒）、closing_report（打烊報告）。例如「每天打烊後給我報告」或「取消每日打烊報告」。設定各自保存，遊戲只會接受當前店與時段的安排。

成功取箱的商品編號和次數用於 F6 常拿商品提示，不增加好感。收工時的銷量快照用於最近三個有紀錄的收工日均值，限近七天。兩者都不會自動買貨。

## 每日開店前巡店

搭配 MOD 1.10.0，在已綁定的對話說「每天開店前幫我巡視牛奶貨架」。插件的 memory 工具用 morning_patrol 儲存本店的商品名稱或編號，留空時巡視就近貨架。以 cancel_patrol 停止往後的巡店。每店一個設定，連線且同伴有空時才開始，每天最多一次。進度以遊戲回報的開始日為準。遊戲離線時不補派舊任務。

## 安裝

需要 DeepSeek Harness 桌面版。插件只用 Node 內建模組。測試和搬移工具需要 Node.js 20 或更新版本。

可直接使用完整安裝包中的 harness-bridge 資料夾，或單獨下載本倉庫。以下範例把它放在 D 槽。

~~~powershell
git clone https://github.com/lolosiyue/dsh-supermarket-bridge.git D:/Mods/dsh-supermarket-bridge
~~~

建議為超市建立專用對話。多人房間預設會顯示這個對話的回覆。需要保留隱私時，請在遊戲端設定 GameChatBroadcast = false。

1. **掛進 DSH**：在 `%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml` 最後加上（路徑換成你這份 repo 的位置，空格寫成 `%20`）：

   ```yaml
   # Supermarket Together bridge
   - insert:
       - id: dsh-supermarket-bridge
         name: "file:///D:/Mods/dsh-supermarket-bridge/src/index.js"
   ```

   改之前先備份這個檔案。改完重開 DSH。

2. **指定超市對話**：在 DSH 開一個新對話，跟她說「把這個對話設為超市遊戲的對話」。她會用 `supermarket_bind_session` 記下這個對話。
   人格、記憶、日記照常共用；只是遊戲裡的閒聊不會塞進你們平常的主對話。

3. **確認遊戲設定**。1.5.0 起僅使用 Harness。遊戲設定的 [Companion] 區段預設開啟聊天。

   ```ini
   GameChat = true
   ```

   `HarnessUrl` 預設 `http://127.0.0.1:18791`；`HarnessTokenFile` 留空會讀 `%USERPROFILE%\.dsh\plugin-data\dsh-supermarket-bridge\token`（插件第一次啟動時自動產生）。

4. 進遊戲，按 T 輸入「你好」並送出。F7 面板狀態列會顯示「DSH：已連線」。

## 設定與檔案

- `%USERPROFILE%\.dsh\plugin-data\dsh-supermarket-bridge\config.json`：`{ "port": 18791, "sessionId": "…" }`。改 port 要同步改模組的 `HarnessUrl`。
  預設 18791 刻意避開 Windows 的動態連接埠範圍（常見為 1024–15000 或 49152 以上）：開了 Hyper-V／WSL 的電腦會在這些範圍裡隨機保留整段連接埠，重開機後還會變，落在裡面就會 `listen EACCES`。可用 `netsh interface ipv4 show excludedportrange protocol=tcp` 檢查。
- `…\status.json`：插件載入進度（`imported`／`applying`／`listening`／`failed`＋錯誤）。DSH 沒有插件日誌時先看這個。
- `…\token`：共享金鑰。刪掉後重開 DSH 會產生新的。
- 插件只綁 `127.0.0.1`，每個請求都要金鑰，帶 `Origin` 標頭（瀏覽器網頁）的請求一律拒絕。

## DSH 沒開或斷線時

遊戲聊天照常送出。房主會看到連線或送達提示，模組不會直接呼叫模型，也不會重送未確認的訊息。重新連上後可繼續聊天。多人房的原生聊天會公開顯示。將 GameChatBroadcast 設為 false 可讓同伴的回覆只顯示給房主。

## 測試

```bash
npm test
```

下載 MOD 倉庫及其子模組後，可執行 MOD 的 `tests/CompanionTests`。端對端測試會在本機啟動橋接核心，檢查 C# 客戶端的連線、聊天、長輪詢、工具往返及錯誤金鑰拒絕。
