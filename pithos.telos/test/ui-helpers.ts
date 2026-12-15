export async function waitForView(
  predicate: () => boolean,
  message = 'Task view did not become ready',
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

export async function waitForTaskLoad(component: {
  render(width: number): readonly string[];
}): Promise<void> {
  await waitForView(() => {
    const text = component.render(120).join('\n');
    return (
      text.length > 0 && !/Loading tasks…|Waiting for interrupted comment submission/.test(text)
    );
  });
}
