// Draft persistence is optional. The composer still works with its local state
// when the browser blocks storage access or runs out of space.
export function readChatDraft(key: string) {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

export function writeChatDraft(key: string, value: string) {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    // Storage access can change between reading, editing and submitting.
  }
}
