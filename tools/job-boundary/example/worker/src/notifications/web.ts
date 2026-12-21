import "server-only";

export const previewUrl = (id: string) => "/account/reminders/" + encodeURIComponent(id);
