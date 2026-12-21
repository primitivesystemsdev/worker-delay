// The worker only needs the formatter.
import { subject } from "@/notifications/subject";

export const reminder = (count: number) => subject(count);
