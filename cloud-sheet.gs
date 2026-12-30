// 貼到 Google 試算表的 Apps Script（擴充功能 → Apps Script），部署成網頁應用程式後，把網址填進遊戲面板「雲端」頁。
// 每個人的腳本會把自己的成長值、鍛造材料紀錄傳上來，再把所有人的下載回去合併。

// 最後兩欄（提供者、上傳時間）由這裡補，腳本送來的列不含這兩欄
const SHEETS = {
  growth: ['key', 'heroId', 'name', 'type', 'typeId', 'tier', 'potential', 'from', 'to', 'place', 'time', 'diff', 'contributor', 'uploadedAt'],
  equipment: ['equipmentId', 'type', 'quality', 'atk', 'def', 'int', 'lck', 'wgt', 'fullDur', 'fullSlots', 'recyclePrice', 'enchantments', 'materials', 'forger', 'craftedTime', 'name', 'contributor', 'uploadedAt'],
  // 地圖編號與換地圖的路線（kind = zone / route），API 打怪換地圖用
  places: ['key', 'kind', 'zone', 'name', 'fromZone', 'fromStage', 'toZone', 'toStage', 'path', 'contributor', 'uploadedAt'],
  // 帳號之間轉帳的傳話（event = request / listed / failed），只新增不修改
  transfers: ['key', 'transferId', 'from', 'to', 'amount', 'mine', 'token', 'event', 'at', 'contributor', 'uploadedAt'],
  // 角色遇過的異常狀態名稱（中毒…），挖礦「不理會」的勾選清單大家共用
  conditions: ['name', 'seenAt', 'contributor', 'uploadedAt'],
  // 抽卡結果（英雄 id 唯一）、刮刮樂每次的花費與獎項（prizes 是 JSON），大家的合起來看機率
  draws: ['heroId', 'at', 'item', 'type', 'tier', 'potential', 'contributor', 'uploadedAt'],
  scratches: ['key', 'at', 'card', 'count', 'cost', 'won', 'prizes', 'contributor', 'uploadedAt'],
  // 自測名稱每天每組（角色＋裝備＋配方＋名稱）一列，% 是換算成測名表尺度的；同一組再傳會蓋掉（件數變多、結果更準）
  nameTests: ['key', 'day', 'hero', 'forge', 'tailor', 'craft', 'type', 'recipe', 'name', 'count', 'atk', 'def', 'int', 'lck', 'wgt', 'dur', 'six', 'scale', 'contributor', 'uploadedAt'],
  // 自測的標準名換算，一組（角色id｜裝備｜配方）一列，data 是 JSON；換瀏覽器、清資料後從這裡讀回來，不用重做標準名
  calibrations: ['key', 'day', 'data', 'contributor', 'uploadedAt'],
};
// 這些分頁同一個鍵再傳就更新那一列（其他分頁第一筆為準）
const UPSERT_SHEETS = ['nameTests', 'calibrations'];
// 一般同步不下載；會一直改寫的分頁，腳本另外用 ?only= 整頁讀
const UPLOAD_ONLY_SHEETS = ['nameTests', 'calibrations'];
// 後來加的欄位接在「上傳時間」後面，舊資料的欄位不用搬；舊版腳本送來沒有這幾欄的列也收（留空）
const EXTRA_COLUMNS = {
  // 開爐當下鍛造師的鍛造／裁縫／工藝（遊戲畫面手動開的爐記不到，留空）
  // purpose：use 自己用／sell 鍊金；nameBonus：開爐當下這個名稱的加成（攻防智幸重耐 %，來源 sheet 測名表／own 自測）
  equipment: ['forge', 'tailor', 'craft', 'purpose', 'nameBonus'],
};
// 跟遊戲腳本的 CLOUD_PAGE_ROWS 要一樣，腳本靠「拿到的列數少於這個」判斷已經抓完
const PAGE_ROWS = 3000;
// 網址拿到的人都能寫，限制單次大小避免被灌爆
const MAX_ROWS_PER_POST = 2000;
const MAX_TEXT_LENGTH = 2000;
// 只留最近幾天的分頁：[時間在第幾欄, 天數]。太舊的上傳直接不收，不然別人第一次同步又把清掉的傳回來
const KEEP_DAYS = { draws: [2, 7], scratches: [2, 7] };
// 傳話只跟最後這麼多列比對有沒有重複（重送都在幾十秒內）
const TRANSFER_DEDUPE_ROWS = 300;

// 清掉過幾列。腳本用「看到第幾列」記進度，列數變少會對不上；給腳本的位置一律加上清掉的數量
function prunedCount(name) {
  return Number(PropertiesService.getScriptProperties().getProperty('pruned_' + name)) || 0;
}

// 成長紀錄各欄的位置（從 0 算）
const GROWTH_HERO = 1;
const GROWTH_TO = 8;
const GROWTH_TIME = 10;
// 等級只會往上，比之前低這麼多級就是轉生重練了（跟插件的 REINCARNATE_LEVEL_DROP 一樣）
const REINCARNATE_LEVEL_DROP = 5;
// 同一隻角色同一級，晚這麼久才又升一次＝轉生後重練的，不是重複上傳
const GROWTH_AGAIN_MILLISECONDS = 3600 * 1000;

function isTooOld(name, row) {
  const rule = KEEP_DAYS[name];
  return Boolean(rule) && cellTime(row[rule[0] - 1]) < Date.now() - rule[1] * 24 * 3600 * 1000;
}

function extraColumns(name) {
  return EXTRA_COLUMNS[name] || [];
}

function sheetFor(name) {
  const book = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = book.getSheetByName(name);
  const header = SHEETS[name].concat(extraColumns(name));
  if (!sheet) {
    sheet = book.insertSheet(name);
    sheet.getRange(1, 1, 1, header.length).setValues([header]);
    sheet.setFrozenRows(1);
  } else if (sheet.getLastColumn() < header.length) {
    // 已經有的分頁補上新欄位的標題
    if (sheet.getMaxColumns() < header.length) sheet.insertColumnsAfter(sheet.getMaxColumns(), header.length - sheet.getMaxColumns());
    sheet.getRange(1, 1, 1, header.length).setValues([header]);
  }
  return sheet;
}

function jsonOutput(data) {
  return ContentService.createTextOutput(JSON.stringify(data)).setMimeType(ContentService.MimeType.JSON);
}

// ?after_growth=N&after_equipment=M&after_places=K：從第 N 筆之後開始給，腳本記住看到哪裡，下次只抓新的
// ?only=transfers：只讀轉帳分頁（每 30 秒看一次，不用連其他分頁一起讀）；after 給負數＝只要最後幾筆
function doGet(event) {
  const result = {};
  // only 可以用逗號列好幾個分頁
  const only = event.parameter.only ? String(event.parameter.only).split(',') : null;
  Object.keys(SHEETS).filter((name) => (only ? only.includes(name) : !UPLOAD_ONLY_SHEETS.includes(name))).forEach((name) => {
    const sheet = sheetFor(name);
    const total = sheet.getLastRow() - 1;
    // ?day_nameTests=2026-12-20：只給那天的列（整個分頁掃一遍，不分頁）
    const day = event.parameter['day_' + name];
    if (day && SHEETS[name][1] === 'day') {
      const width = SHEETS[name].length;
      const all = total > 0 ? sheet.getRange(2, 1, total, width).getValues() : [];
      result[name] = { rows: all.filter((row) => String(row[1]) === day).map((row) => row.slice(0, width - 1)), next: total };
      return;
    }
    const asked = Number(event.parameter['after_' + name]) || 0;
    const pruned = prunedCount(name);
    // 位置比總數還大（試算表換過、手動刪過列）：從頭重給（腳本用 id 去重，不會重複）
    const after = asked < 0 ? Math.max(0, total + asked) : asked > pruned + total ? 0 : Math.max(0, asked - pruned);
    const count = Math.max(0, Math.min(PAGE_ROWS, total - after));
    const base = SHEETS[name].length;
    const extra = extraColumns(name).length;
    // 上傳時間不用給腳本；新加的欄位接在提供者後面
    const rows = count ? sheet.getRange(2 + after, 1, count, base + extra).getValues().map((row) => row.slice(0, base - 1).concat(row.slice(base))) : [];
    // 傳話的文字前面加過 '（見 appendTransfers），萬一留在內容裡就拿掉
    result[name] = { rows: name === 'transfers' ? rows.map((row) => row.map(plainText)) : rows, next: pruned + after + count };
  });
  // 腳本看到這個才會送新欄位，不然舊版試算表會把整列當格式不對丟掉
  result.columns = EXTRA_COLUMNS;
  return jsonOutput(result);
}

function plainText(value) {
  return typeof value === 'string' && value.charAt(0) === "'" ? value.slice(1) : value;
}

// 傳話要快，不能跟抽卡、裝備的大批上傳一起排隊：appendRow 本身不會互相蓋掉，不用鎖
function appendTransfers(rows, contributor, now) {
  const sheet = sheetFor('transfers');
  const width = SHEETS.transfers.length;
  const last = sheet.getLastRow();
  const count = Math.min(TRANSFER_DEDUPE_ROWS, last - 1);
  const known = new Set(count > 0 ? sheet.getRange(last - count + 1, 1, count, 1).getValues().map((row) => String(plainText(row[0]))) : []);
  let added = 0;
  rows.forEach((row) => {
    if (!Array.isArray(row) || row.length !== width - 2) return;
    const key = String(row[0]);
    if (!key || known.has(key)) return;
    known.add(key);
    // 前面加 ' 才會當純文字，不然「+」開頭的密文會變成公式
    sheet.appendRow(row.concat([contributor, now]).map((value) => (typeof value === 'number' && isFinite(value) ? value : String(value) && "'" + String(value).slice(0, MAX_TEXT_LENGTH))));
    added++;
  });
  return added;
}

function doPost(event) {
  let lock = null;
  try {
    const body = JSON.parse(event.postData.contents);
    const contributor = String(body.contributor || '未署名').slice(0, 30);
    const now = new Date().toISOString();
    const added = {};
    // 每個分頁都要回一個數字：腳本用有沒有這一項判斷試算表是不是舊版
    Object.keys(SHEETS).forEach((name) => (added[name] = 0));
    const hasRows = (name) => Array.isArray(body[name]) && body[name].length > 0;
    if (hasRows('transfers')) added.transfers = appendTransfers(body.transfers.slice(0, MAX_ROWS_PER_POST), contributor, now);
    // 只碰這次有送資料的分頁：以前每次都把全部分頁的鍵讀一遍，資料多了一次要 40 秒，後面的全部排到逾時
    const names = Object.keys(SHEETS).filter((name) => name !== 'transfers' && hasRows(name));
    if (names.length) {
      lock = LockService.getScriptLock();
      if (!lock.tryLock(25000)) {
        lock = null;
        return jsonOutput({ ok: false, error: '雲端忙碌中，等一下再傳' });
      }
    }
    names.forEach((name) => {
      const width = SHEETS[name].length;
      const extra = extraColumns(name).length;
      const incoming = body[name].slice(0, MAX_ROWS_PER_POST).filter((row) => !Array.isArray(row) || !isTooOld(name, row));
      if (!incoming.length) return;
      const sheet = sheetFor(name);
      const last = sheet.getLastRow();
      // 第一欄是唯一鍵，同一筆不管誰傳、傳幾次都只留一份
      const keyRows = new Map(last > 1 ? sheet.getRange(2, 1, last - 1, 1).getValues().map((row, index) => [String(row[0]), index + 2]) : []);
      const known = new Set(keyRows.keys());
      const upsert = UPSERT_SHEETS.includes(name);
      const fresh = [];
      let updated = 0;
      incoming.forEach((row) => {
        // 新欄位可以只帶前幾個（舊版腳本），沒帶的留空
        if (!Array.isArray(row) || row.length < width - 2 || row.length > width - 2 + extra) return;
        const key = String(row[0]);
        if (!key) return;
        const cells = row.map((value) => (typeof value === 'number' && isFinite(value) ? value : String(value).slice(0, MAX_TEXT_LENGTH)));
        const extras = cells.slice(width - 2);
        while (extras.length < extra) extras.push('');
        const line = cells.slice(0, width - 2).concat([contributor, now], extras);
        const again = name === 'growth' && keyRows.has(key) && Number(row[GROWTH_TIME]) - cellTime(sheet.getRange(keyRows.get(key), GROWTH_TIME + 1, 1, 1).getValues()[0][0]) > GROWTH_AGAIN_MILLISECONDS;
        // 同一批裡同鍵的只收一筆
        if (again) keyRows.delete(key);
        if (known.has(key) && !again) {
          if (!upsert || !keyRows.has(key)) return;
          const range = sheet.getRange(keyRows.get(key), 1, 1, width + extra);
          range.setNumberFormats([line.map((value) => (typeof value === 'number' ? 'General' : '@'))]);
          range.setValues([line]);
          updated++;
          return;
        }
        known.add(key);
        fresh.push(line);
      });
      if (fresh.length) {
        const needed = last + fresh.length - sheet.getMaxRows();
        if (needed > 0) sheet.insertRowsAfter(sheet.getMaxRows(), needed);
        const range = sheet.getRange(last + 1, 1, fresh.length, width + extra);
        // 文字欄設成純文字，不然「2026-10-11T…」、「3/4」這類內容會被試算表自動轉成日期
        range.setNumberFormats(fresh.map((row) => row.map((value) => (typeof value === 'number' ? 'General' : '@'))));
        range.setValues(fresh);
      }
      added[name] = fresh.length + updated;
    });
    // 真的寫進去才放鎖，不然下一個拿到的最後一列是舊的
    if (lock) SpreadsheetApp.flush();
    return jsonOutput({ ok: true, added, columns: EXTRA_COLUMNS });
  } catch (error) {
    return jsonOutput({ ok: false, error: String(error) });
  } finally {
    if (lock) lock.releaseLock();
  }
}

// ---------- 手動清理（在 Apps Script 編輯器選函式按「執行」；網址呼叫不到） ----------
// 清之前先「檔案 → 建立副本」備份。清掉後插件下次同步會從頭重抓剩下的列

// 鍛造裝備：只留今天（試算表時區的 00:00 之後）做的
function pruneEquipmentBeforeToday() {
  const tz = Session.getScriptTimeZone();
  const cutoff = new Date(Utilities.formatDate(new Date(), tz, "yyyy-MM-dd'T'00:00:00XXX")).getTime();
  // craftedTime 在第 15 欄
  return pruneSheet('equipment', 15, cutoff);
}

// 抽卡、刮刮樂：只留最近 7 天（天數在 KEEP_DAYS）。第一次資料多，兩個分開執行比較不會超過 6 分鐘
function pruneDraws() {
  return pruneByKeepDays('draws');
}

function pruneScratches() {
  return pruneByKeepDays('scratches');
}

// 之後每天清一次：Apps Script 左邊「觸發條件」→ 新增 → 函式選這個、時間驅動、每日計時器
function pruneOldRecords() {
  return [pruneDraws(), pruneScratches(), pruneGrowthBeforeReincarnation()].join('；');
}

// 成長：轉生過的角色只留最後一次轉生之後的
function pruneGrowthBeforeReincarnation() {
  return pruneRows('growth', (sheet, last) => {
    const heroes = new Map();
    sheet.getRange(2, 1, last - 1, GROWTH_TIME + 1).getValues().forEach((row, index) => {
      const id = String(row[GROWTH_HERO]);
      if (!heroes.has(id)) heroes.set(id, []);
      heroes.get(id).push({ row: index + 2, to: Number(row[GROWTH_TO]), time: cellTime(row[GROWTH_TIME]) });
    });
    const keep = [];
    heroes.forEach((records) => {
      // 看不懂時間的排不了先後，留著
      const timed = records.filter((record) => record.time > 0).sort((first, second) => first.time - second.time || first.to - second.to);
      let highest = 0;
      let start = 0;
      timed.forEach((record, index) => {
        if (highest - record.to >= REINCARNATE_LEVEL_DROP) {
          start = index;
          highest = record.to;
        } else highest = Math.max(highest, record.to);
      });
      records.filter((record) => !(record.time > 0)).concat(timed.slice(start)).forEach((record) => keep.push(record.row));
    });
    return keep.sort((first, second) => first - second);
  });
}

function pruneByKeepDays(name) {
  const rule = KEEP_DAYS[name];
  return pruneSheet(name, rule[0], Date.now() - rule[1] * 24 * 3600 * 1000);
}

function cellTime(value) {
  if (value instanceof Date) return value.getTime();
  const number = Number(value);
  if (isFinite(number) && number > 1e12) return number;
  const parsed = Date.parse(String(value));
  return isFinite(parsed) ? parsed : NaN;
}

// 時間比 cutoff 早的列刪掉；看不懂時間的列留著
function pruneSheet(name, timeColumn, cutoff) {
  return pruneRows(name, (sheet, last) => {
    const keep = [];
    sheet.getRange(2, timeColumn, last - 1, 1).getValues().forEach((row, index) => {
      if (!(cellTime(row[0]) < cutoff)) keep.push(index + 2);
    });
    return keep;
  });
}

// keepOf 回傳要留的列號（由小到大），其他刪掉。
// 讀資料不鎖（插件一直在上傳，鎖住太久會互卡）；只有最後「抄到後面＋刪前面整段」才鎖。
// 讀完之後別人新傳上來的列接在最後面，不在刪除範圍內，會留著
function pruneRows(name, keepOf) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!sheet) throw new Error('找不到分頁 ' + name);
  const last = sheet.getLastRow();
  if (last < 2) return '沒有資料';
  const width = sheet.getLastColumn();
  const keep = keepOf(sheet, last);
  const removed = last - 1 - keep.length;
  if (!removed) return '沒有要刪的';
  // 要刪的可能零散夾在中間，一段一段讀會慢到超過 6 分鐘：整塊讀進來再挑，沒有要留的那塊不讀
  const kept = [];
  const chunk = 20000;
  let next = 0;
  while (next < keep.length) {
    const first = keep[next];
    const rows = sheet.getRange(first, 1, Math.min(chunk, last - first + 1), width).getValues();
    while (next < keep.length && keep[next] < first + rows.length) kept.push(rows[keep[next++] - first]);
  }
  const formats = kept.map((row) => row.map((value) => (typeof value === 'number' ? 'General' : '@')));
  const lock = LockService.getScriptLock();
  // 上傳一次可能要十幾秒，等久一點；整個執行最多 6 分鐘
  lock.waitLock(150000);
  try {
    const now = sheet.getLastRow();
    sheet.insertRowsAfter(now, Math.max(1, kept.length));
    if (kept.length) {
      const range = sheet.getRange(now + 1, 1, kept.length, width);
      range.setNumberFormats(formats);
      range.setValues(kept);
    }
    sheet.deleteRows(2, last - 1);
    SpreadsheetApp.flush();
    PropertiesService.getScriptProperties().setProperty('pruned_' + name, String(prunedCount(name) + removed));
  } finally {
    lock.releaseLock();
  }
  const text = name + '：刪掉 ' + removed + ' 列，留下 ' + kept.length + ' 列';
  Logger.log(text);
  return text;
}
