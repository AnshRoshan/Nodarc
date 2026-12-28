// All values were already read as the poll's aggregate tallies. Do not
// accept the viewer's own choice or any identity in this presentation model.
type PollOptionTotal = { position: number; label: string; votes: number };

export function pollVoteCount(count: number): string {
  return `${count} ${count === 1 ? "vote" : "votes"}`;
}

function roundedShare(votes: number, total: number): string | null {
  if (total === 0) return null;
  if (votes === 0) return "0%";
  if (votes === total) return "100%";
  const rounded = Math.round(votes / total * 100);
  // Do not describe a nonzero share as zero, or a partial share as all votes.
  if (rounded === 0) return "<1%";
  if (rounded === 100) return ">99%";
  return `${rounded}%`;
}

export function groupPollResults(question: string, options: readonly PollOptionTotal[]) {
  const total = options.reduce((sum, option) => sum + option.votes, 0);
  const highest = options.reduce((max, option) => Math.max(max, option.votes), 0);
  const tied = highest > 0 && options.filter(option => option.votes === highest).length > 1;
  const rows = options.map(({ position, label, votes }) => ({
    position,
    label,
    votes,
    share: total > 0 ? votes / total * 100 : 0,
    shareLabel: roundedShare(votes, total),
    lead: highest > 0 && votes === highest ? (tied ? "Tied for lead" : "Leading") : null,
  }));
  const totalLabel = total === 0 ? "No votes yet" : pollVoteCount(total);
  const copyText = [
    `Poll: ${question}`,
    total === 0 ? totalLabel : `${totalLabel} total (rounded shares)`,
    ...rows.map(row => `- ${row.label}: ${pollVoteCount(row.votes)}${row.shareLabel == null ? "" : ` (${row.shareLabel})`}${row.lead ? ` · ${row.lead}` : ""}`),
  ].join("\n");
  return { totalLabel, rows, copyText };
}
