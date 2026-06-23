const dayMap: Record<string, string> = {
  Sun: "sun",
  Mon: "mon",
  Tue: "tue",
  Wed: "wed",
  Thu: "thu",
  Fri: "fri",
  Sat: "sat",
};

export interface ZonedMinute {
  date: string;
  day: "sun" | "mon" | "tue" | "wed" | "thu" | "fri" | "sat";
  time: string;
}

export function zonedMinute(date: Date, timezone: string): ZonedMinute {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);

  const lookup = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const hour = lookup.hour === "24" ? "00" : lookup.hour;
  return {
    date: `${lookup.year}-${lookup.month}-${lookup.day}`,
    day: (dayMap[lookup.weekday ?? ""] ?? "sun") as ZonedMinute["day"],
    time: `${hour}:${lookup.minute}`,
  };
}
