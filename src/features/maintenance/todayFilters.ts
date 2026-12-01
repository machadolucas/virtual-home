export const TODAY_QUEUES = ["all", "attention", "upcoming", "waiting", "later"] as const;
export type TodayQueue = typeof TODAY_QUEUES[number];

export const QUEUE_LABELS: Record<TodayQueue, string> = {
  all: "Overview",
  attention: "Needs action",
  upcoming: "Upcoming",
  waiting: "Waiting",
  later: "Later",
};
