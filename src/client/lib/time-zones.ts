export const localTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

export const timeZones: string[] = [...new Set([localTimeZone, "UTC", ...Intl.supportedValuesOf("timeZone")])];
