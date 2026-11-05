export function ErrorMessage(msg: string) {
  try {
    if (window.antdApp?.message) {
      window.antdApp.message.error({
        content: msg,
        key: 'errorMessageKey',
      });
      return;
    }
  } catch { }

  // Fallback when AntD app instance is not ready yet
  console.error(msg);
}
