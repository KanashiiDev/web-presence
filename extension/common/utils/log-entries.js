// Merge log and activity entries into one chronologically ordered list, tagged by channel.
function mergeChannelEntries(logEntries, activityEntries) {
  const tagged = [...logEntries.map((e) => ({ ...e, channel: "log" })), ...activityEntries.map((e) => ({ ...e, channel: "activity" }))];
  return tagged.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
}
