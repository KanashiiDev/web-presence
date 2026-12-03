// Returns true when remoteVersion is strictly newer than localVersion.
// Accepts SemVer or free-form strings; non-numeric parts are stripped.
function isNewerVersion(remote, local) {
  if (!remote || !local || remote === local) return false;
  const toNum = (v) =>
    String(v)
      .replace(/[^0-9.]/g, "")
      .split(".")
      .map(Number);
  const r = toNum(remote);
  const l = toNum(local);
  const len = Math.max(r.length, l.length);
  for (let i = 0; i < len; i++) {
    const rv = r[i] ?? 0;
    const lv = l[i] ?? 0;
    if (rv > lv) return true;
    if (rv < lv) return false;
  }
  return false;
}
