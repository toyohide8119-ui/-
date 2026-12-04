// みんなの在庫帳：新しい予定が登録されたら、通知をオンにした端末に知らせる。
// GitHub Actions（.github/workflows/notify.yml）から5分ごとに動く。
//
// 使うもの（Firestore）
//   plans          … 予定（createdAt・createdBy を見る）
//   pushSubs       … 通知を受け取る端末（アプリで「通知を受け取る」を押すと1件できる。だれも読めない）
//   config/vapid   … 通知を送るための鍵（初回に自動で作る。だれも読めない）
//   config/vapidPub… 鍵の公開部分（アプリが読む）
//   config/pushState … どこまで知らせたか（だれも読めない）
//
// 必要な GitHub の Secret：FIREBASE_SERVICE_ACCOUNT（Firebase のサービスアカウントの鍵 JSON）
"use strict";
const admin = require("firebase-admin");
const webpush = require("web-push");

const MARGIN = 15 * 60e3; // 端末の時計のずれや、遅れて届いた予定を拾うための余裕
const KEEP_IDS = 300;     // 知らせ済みの予定の番号を覚えておく数
const MAX_EACH = 3;       // 1回にこれより多いときは「◯件」とまとめる

const WD = ["日", "月", "火", "水", "木", "金", "土"];
const dLabel = (k) => { const [y, m, d] = k.split("-").map(Number); return m + "/" + d + "（" + WD[new Date(y, m - 1, d).getDay()] + "）"; };
const KIND = { out: "出庫", make: "製造" };

function siteUrl() {
  if (process.env.SITE_URL) return process.env.SITE_URL;
  const [owner, repo] = String(process.env.GITHUB_REPOSITORY || "").split("/");
  return owner && repo ? "https://" + owner.toLowerCase() + ".github.io/" + repo + "/" : "https://example.invalid/";
}

function messageFor(plans) {
  if (plans.length > MAX_EACH) {
    return [{ title: "新しい予定が" + plans.length + "件入りました", body: plans.map((p) => dLabel(p.date) + " " + p.name).slice(0, 6).join("\n") + (plans.length > 6 ? "\nほか" : ""), tag: "plans" }];
  }
  return plans.map((p) => ({
    title: "新しい予定：" + (KIND[p.kind] || "予定") + " " + dLabel(p.date),
    body: [p.name + "　" + (KIND[p.kind] || "") + " " + p.qty + (p.unit || ""),
      [p.memo, p.place && "現場：" + p.place].filter(Boolean).join("　"),
      p.createdByName && "登録：" + p.createdByName].filter(Boolean).join("\n"),
    tag: "plan-" + p.id,
  }));
}

async function main() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) {
    console.log("::warning::FIREBASE_SERVICE_ACCOUNT が設定されていないので、通知は送りません（README の「予定の通知」を見て設定してください）");
    return;
  }
  let cred;
  try { cred = JSON.parse(raw); } catch {
    console.log("::error::FIREBASE_SERVICE_ACCOUNT の中身が JSON として読めません。ダウンロードした鍵ファイルの中身を、そのまま全部貼ってください");
    process.exitCode = 1; return;
  }
  if (!admin.apps.some((a) => a && a.name === "[DEFAULT]")) admin.initializeApp({ credential: admin.credential.cert(cred) });
  const db = admin.firestore();
  const now = Date.now();

  // 鍵（初回だけ作る）
  const keyRef = db.doc("config/vapid");
  let keys = (await keyRef.get()).data();
  if (!keys || !keys.publicKey || !keys.privateKey) {
    keys = webpush.generateVAPIDKeys();
    await keyRef.set({ ...keys, createdAt: now });
    console.log("通知用の鍵を作りました");
  }
  await db.doc("config/vapidPub").set({ key: keys.publicKey }); // アプリが読む（毎回同じ値）
  webpush.setVapidDetails(siteUrl(), keys.publicKey, keys.privateKey);

  // どこまで知らせたか
  const stRef = db.doc("config/pushState");
  const st = (await stRef.get()).data();
  if (!st) {
    // 初めて動いたときは、今までの予定は知らせない
    const before = await db.collection("plans").where("createdAt", ">", now - MARGIN).get();
    await stRef.set({ lastAt: now, sent: before.docs.map((d) => d.id) });
    console.log("通知を始めました（これより前の予定は知らせません）");
    return;
  }
  const sent = new Set(st.sent || []);
  const snap = await db.collection("plans").where("createdAt", ">", Math.max(0, num(st.lastAt) - MARGIN)).get();
  const fresh = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
    .filter((p) => !sent.has(p.id) && p.status === "open")
    .sort((a, b) => num(a.createdAt) - num(b.createdAt));
  if (!fresh.length) { console.log("新しい予定はありません"); return; }

  const subs = (await db.collection("pushSubs").get()).docs;
  console.log("新しい予定 " + fresh.length + " 件、通知を受け取る端末 " + subs.length + " 台");
  let ok = 0, gone = 0, ng = 0;
  for (const s of subs) {
    const sub = s.data();
    // 自分で入れた予定は、自分の端末には知らせない
    const mine = fresh.filter((p) => !(sub.me && p.createdBy && p.createdBy === sub.me));
    if (!mine.length) continue;
    for (const m of messageFor(mine)) {
      try {
        await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          JSON.stringify({ ...m, url: siteUrl() }), { TTL: 24 * 3600, urgency: "normal" });
        ok++;
      } catch (e) {
        // 404・410 … その端末で通知がやめられた（アプリを消した等）。届け先を消す
        if (e && (e.statusCode === 404 || e.statusCode === 410)) { await s.ref.delete(); gone++; break; }
        ng++;
        console.log("::warning::送れなかった端末があります（" + (e && e.statusCode) + "）");
      }
    }
  }
  const ids = [...sent, ...fresh.map((p) => p.id)].slice(-KEEP_IDS);
  const lastAt = Math.max(num(st.lastAt), ...fresh.map((p) => num(p.createdAt)));
  await stRef.set({ lastAt, sent: ids });
  console.log("送った " + ok + "／届け先を消した " + gone + "／失敗 " + ng);
}
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }

module.exports = { main, messageFor };
if (require.main === module) {
  main().catch((e) => {
    // 一時的な通信エラーで5分ごとに失敗メールが届かないよう、注意だけ出して終わる。鍵や権限の誤りは失敗にする
    const msg = String((e && e.message) || e);
    if (/credential|permission|PERMISSION_DENIED|UNAUTHENTICATED|invalid_grant|private key/i.test(msg)) {
      console.log("::error::Firebase に接続できません。FIREBASE_SERVICE_ACCOUNT の鍵が正しいか確かめてください：" + msg);
      process.exitCode = 1;
    } else {
      console.log("::warning::今回は確かめられませんでした（次の回にもう一度確かめます）：" + msg);
    }
  });
}
