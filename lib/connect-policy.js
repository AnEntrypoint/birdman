export async function directFirst({ attemptDirect, attemptRelay, relaySetting, onFallback = () => {}, directAttempts = 2 }) {
  let failed;
  for (let attempt = 0; attempt < directAttempts; attempt += 1) {
    try {
      return await attemptDirect();
    } catch (error) {
      if (error.refused || error.message === 'absent') throw error;
      failed = error;
    }
  }
  const setting = relaySetting();
  if (!setting) throw failed;
  onFallback(setting, failed);
  return attemptRelay(setting);
}
