// Google Apps Script: push sheet edits to GitHub, debounced.
//
// Edited locally in the repo (scripts/sheets/) and deployed with
// `npm run sheets:push` (clasp). Do not paste by hand.
//
// What it does: every edit resets a 10-minute timer; when the sheet has been quiet
// for 10 straight minutes, it records one request on the sheet-refresh branch.
// GitHub Actions runs the refresh on main and deploys the committed CSVs to Pages.
// Manual pushes: sidebar "Push Now" button and the menu's "Push to Site".
//
// One-time setup (already done for this sheet; here for rebuild-from-scratch):
// 1. GitHub fine-grained personal access token, repository access ONLY
//    maxwagner/coffer-chaser, permission Contents: Read and write. This writes
//    only a request marker. The workflow uses its own token to refresh and deploy.
// 2. Apps Script Project Settings (gear icon) > Script Properties:
//      GH_TOKEN = <the token>
// 3. Run `setup` once in the script editor (installs the onChange trigger).
// 4. Test with the sidebar's Push Now: expect a "Refresh data snapshots" run
//    in the repo's Actions tab.

const REPO = "maxwagner/coffer-chaser";
const REQUEST_BRANCH = "sheet-refresh";
const REQUEST_FILE = ".sheet-refresh-request.json";
const DEBOUNCE_MINUTES = 10;

// Run this once by hand to install the onChange trigger.
function setup() {
  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === "queuePush")
    .forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger("queuePush")
    .forSpreadsheet(SpreadsheetApp.getActiveSpreadsheet())
    .onChange()
    .create();
}

// onChange handler: trailing debounce. Delete any pending firePush timer and
// schedule a fresh one DEBOUNCE_MINUTES out, so the push only happens once the
// sheet has been idle that long.
function queuePush() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return; // another edit is already rescheduling
  try {
    ScriptApp.getProjectTriggers()
      .filter((t) => t.getHandlerFunction() === "firePush")
      .forEach((t) => ScriptApp.deleteTrigger(t));
    ScriptApp.newTrigger("firePush")
      .timeBased()
      .after(DEBOUNCE_MINUTES * 60 * 1000)
      .create();
  } finally {
    lock.releaseLock();
  }
}

// Same debounce, for SCRIPT-driven writes. Apps Script's onChange trigger does not
// fire for changes a script makes, so anything this project writes (PriceTracker's
// PriceLog append, item removal, merges) is invisible to queuePush and would sit in
// the sheet unpushed until a human happened to type in a cell — which is exactly how
// the snapshot froze at 2026-08-07 while the sheet had rows through 08-16. Those
// writers call this instead. Never throws: a push that can't be queued must not take
// down the price-logging run that just succeeded.
function queuePushAfterScriptWrite() {
  try {
    queuePush();
  } catch (e) {
    console.error("queuePushAfterScriptWrite: " + (e && e.message ? e.message : e));
  }
}

// Leave any pending automatic push in place. It can pick up changes that Google
// has not propagated to its published CSV exports at the time of the manual push.
function pushNow() {
  try {
    const sha = requestSiteRefresh();
    return { ok: true, msg: `Refresh queued (${sha.slice(0, 7)}).`, url: `https://github.com/${REPO}/commit/${sha}/checks` };
  } catch (e) {
    return { ok: false, msg: String(e.message || e) };
  }
}

// Same manual push, but for the 🪙 menu (menu items can't render a sidebar msg box).
function pushToSiteMenu() {
  const res = pushNow();
  SpreadsheetApp.getUi().alert(res.ok ? `${res.msg}\n${res.url}` : "Push failed: " + res.msg);
}

function firePush(event) {
  try {
    if (event?.triggerUid && !ScriptApp.getProjectTriggers().some((t) => t.getUniqueId() === event.triggerUid)) return;
    return requestSiteRefresh();
  } finally {
    if (event?.triggerUid) ScriptApp.getProjectTriggers()
      .filter((t) => t.getUniqueId() === event.triggerUid)
      .forEach((t) => ScriptApp.deleteTrigger(t));
  }
}

function requestSiteRefresh() {
  const token = PropertiesService.getScriptProperties().getProperty("GH_TOKEN");
  if (!token) throw new Error("Script property GH_TOKEN is not set");
  const url = `https://api.github.com/repos/${REPO}/contents/${REQUEST_FILE}`;
  const options = {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
    muteHttpExceptions: true,
  };
  const requestedAt = new Date().toISOString();
  const payload = {
    branch: REQUEST_BRANCH,
    message: `Queue Sheet refresh ${requestedAt}`,
    content: Utilities.base64Encode(JSON.stringify({ requestedAt, requestId: Utilities.getUuid() }) + "\n"),
  };
  // Serialize updates from the Sheet so file revisions do not race one another.
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const existing = UrlFetchApp.fetch(`${url}?ref=${REQUEST_BRANCH}`, options);
    if (existing.getResponseCode() === 200) {
      payload.sha = JSON.parse(existing.getContentText()).sha;
    } else if (existing.getResponseCode() !== 404) {
      throw githubRequestError("read the refresh request", existing);
    }
    const saved = UrlFetchApp.fetch(url, {
      ...options, method: "put", contentType: "application/json", payload: JSON.stringify(payload),
    });
    if (![200, 201].includes(saved.getResponseCode())) throw githubRequestError("queue the refresh", saved);
    const sha = JSON.parse(saved.getContentText()).commit?.sha;
    if (!sha || !/^[0-9a-f]{40}$/.test(sha)) throw new Error("GitHub did not return a refresh request commit");
    console.log(`Queued Coffer Chaser refresh ${sha}`);
    return sha;
  } finally {
    lock.releaseLock();
  }
}

function githubRequestError(action, response) {
  let message = "";
  try { message = JSON.parse(response.getContentText()).message || ""; } catch { /* no JSON error */ }
  return new Error(`GitHub could not ${action} (HTTP ${response.getResponseCode()})${message ? `: ${message}` : "."}`);
}
