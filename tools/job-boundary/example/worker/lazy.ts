// Whether this fails at startup or at the first call depends on the build.
export async function reminder(count: number) {
  const { subject } = await import("@/notifications/index");
  return subject(count);
}
