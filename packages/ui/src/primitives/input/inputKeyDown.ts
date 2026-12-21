/** WebKit 结束组词的那次按键可能只有 229 标记。 */
export function isCompositionKey(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}
