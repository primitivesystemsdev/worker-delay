// The web entry also re-exports a route helper.
import { subject } from "@/notifications/index";

export const reminder = (count: number) => subject(count);
