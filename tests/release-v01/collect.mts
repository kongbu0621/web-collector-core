import { collect, validateConfig, validateRequest, type CollectEvent } from 'web-collector-core';

// Exercise the installed type declarations and execute the emitted JavaScript.
export async function collectTyped(config: unknown, input: unknown, data_dir: string): Promise<CollectEvent[]> {
  const source = validateConfig(config);
  const request = validateRequest(input, source);
  const events: CollectEvent[] = [];
  for await (const event of collect(request, { source, data_dir })) events.push(event);
  return events;
}
