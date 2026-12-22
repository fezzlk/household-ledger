// 楽天カードの「カード利用のお知らせ」(確定版) を、くらし通帳へ送る Google Apps Script。
// 速報版は利用先がないため使わない。設定はスクリプト プロパティに置き、このファイルには値を書かない。
//   LEDGER_URL    くらし通帳のURL（末尾の / なし）
//   INGEST_TOKEN  設定画面で発行した取込用トークン
//   START_DATE    この利用日以降だけを取り込む（YYYY-MM-DD）

const SENDER = 'info@mail.rakuten-card.co.jp';
const SUBJECT_PREFIX = 'カード利用のお知らせ';
const SEARCH = 'from:' + SENDER + ' subject:' + SUBJECT_PREFIX + ' newer_than:30d';

/** 本文から利用明細を取り出す。1件でも読めなければ例外にする（黙って欠落させない）。 */
function parseNotices(body) {
  const blocks = body.replace(/\r/g, '').split(/^■利用日[:：]/m).slice(1);
  if (!blocks.length) throw new Error('利用明細が見つかりません。メールの形式が変わった可能性があります');
  return blocks.map(function (block) {
    const date = /^\s*(\d{4})\/(\d{2})\/(\d{2})/.exec(block);
    const merchant = /^■利用先[:：][ \t　]*(.+)$/m.exec(block);
    const amount = /^■利用金額[:：]\s*(-?[\d,]+)\s*円/m.exec(block);
    if (!date || !merchant || !amount) throw new Error('利用明細の項目を読み取れません');
    return {
      date: date[1] + '-' + date[2] + '-' + date[3],
      description: merchant[1].normalize('NFKC').trim().slice(0, 160),
      amount: Number(amount[1].replace(/,/g, '')),
    };
  });
}

/** Gmail が付けた認証結果で、楽天カードのドメインからの送信かを確認する。 */
function isAuthentic(raw) {
  const headers = raw.split(/\r?\n\r?\n/)[0].replace(/\r?\n[ \t]+/g, ' ');
  // 先頭の Authentication-Results が受信側 (Gmail) のもの。後ろのものは送信側が書ける。
  const result = /^Authentication-Results:(.*)$/im.exec(headers);
  return !!result && /^\s*mx\.google\.com;/.test(result[1]) &&
    /\bdmarc=pass\b[^;]*\bheader\.from=mail\.rakuten-card\.co\.jp\b/.test(result[1]);
}

function isTarget(message) {
  return message.getFrom().indexOf(SENDER) !== -1 && message.getSubject().indexOf(SUBJECT_PREFIX) === 0;
}

function findMessages() {
  const found = [];
  for (let start = 0; ; start += 100) {
    const threads = GmailApp.search(SEARCH, start, 100);
    threads.forEach(function (t) { t.getMessages().forEach(function (m) { if (isTarget(m)) found.push(m); }); });
    if (threads.length < 100) return found;
  }
}

function noticesOf(message, startDate) {
  if (!isAuthentic(message.getRawContent())) throw new Error('送信元を認証できません');
  return parseNotices(message.getPlainBody())
    .map(function (n, i) { n.externalId = message.getId() + '-' + i; return n; })
    // 0円以下（返金など）は取り込まない。
    .filter(function (n) { return n.date >= startDate && n.amount > 0; });
}

/** 送らずに、読み取り結果だけをログに出す。最初の確認用。 */
function preview() {
  findMessages().forEach(function (m) {
    Logger.log(JSON.stringify(noticesOf(m, '0000-00-00')));
  });
}

/** 時間主導型トリガーで実行する本体。 */
function run() {
  const props = PropertiesService.getScriptProperties();
  const url = props.getProperty('LEDGER_URL');
  const token = props.getProperty('INGEST_TOKEN');
  const startDate = props.getProperty('START_DATE');
  if (!url || !token || !/^\d{4}-\d{2}-\d{2}$/.test(startDate || '')) {
    throw new Error('LEDGER_URL・INGEST_TOKEN・START_DATE を設定してください');
  }
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    const done = JSON.parse(props.getProperty('DONE') || '[]');
    const messages = findMessages();
    const failures = [];
    messages.forEach(function (m) {
      if (done.indexOf(m.getId()) !== -1) return;
      try {
        const notices = noticesOf(m, startDate);
        if (notices.length) send(url, token, notices);
        done.push(m.getId());
      } catch (e) {
        failures.push(m.getId() + ': ' + e.message);
      }
    });
    // 検索期間から外れたIDは捨てる。
    const current = messages.map(function (m) { return m.getId(); });
    props.setProperty('DONE', JSON.stringify(done.filter(function (id) { return current.indexOf(id) !== -1; })));
    // 失敗すると Apps Script がメールで知らせる。失敗分は次回もう一度試す。
    if (failures.length) throw new Error('取り込めないメールがあります\n' + failures.join('\n'));
  } finally {
    lock.releaseLock();
  }
}

function send(url, token, notices) {
  for (let i = 0; i < notices.length; i += 100) {
    const response = UrlFetchApp.fetch(url + '/api/ingest/card-notices', {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + token, 'X-Ledger-Request': '1' },
      payload: JSON.stringify({ notices: notices.slice(i, i + 100) }),
      followRedirects: false,
      muteHttpExceptions: true,
    });
    if (response.getResponseCode() !== 200) {
      throw new Error('送信に失敗しました（HTTP ' + response.getResponseCode() + '） ' + response.getContentText().slice(0, 200));
    }
    const result = JSON.parse(response.getContentText());
    Logger.log('追加 ' + result.added.length + ' / 登録済み ' + result.skipped.length +
      ' / 重複の可能性 ' + result.possibleDuplicates.length + ' / 内容の不一致 ' + result.conflicts.length);
  }
}
