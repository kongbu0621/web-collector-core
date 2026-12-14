import { AsyncLocalStorage } from 'node:async_hooks';
import { bindMethodsToServiceLocator, EventType, RequestQueue, StorageInstanceManager, ServiceLocator } from '@crawlee/core';
import { checkAbort } from '../contracts/errors.js';
import type { ResourceScope } from './resource-scope.js';

// Crawlee 4.0.0 shares its storage cache and event manager across locators.
// Keep a private cache, without capturing the run in a locator callback.
export class SchedulerServices extends ServiceLocator {
  private readonly stores = new StorageInstanceManager();
  override getStorageInstanceManager() { return this.stores; }
}

export async function openScheduler<T extends { destroy(): Promise<void> }>(
  services: SchedulerServices, owner: ResourceScope, signal: AbortSignal, create: (queue: RequestQueue) => T,
): Promise<T> {
  owner.defer('crawler-cache', () => services.getStorageInstanceManager().clearCache(), 30);
  const { run } = bindMethodsToServiceLocator(services, {});
  const getEvents = services.getEventManager;
  const shared = services.getEventManager();

  // RequestQueue.open registers an anonymous migration listener. Capture its
  // identity only in the queue's scope. The first registration also starts
  // a process timer, which must not inherit this epoch's async context.
  const on: typeof shared.on = AsyncLocalStorage.bind((event, listener) => {
    if (event === EventType.MIGRATING)
      owner.defer('queue-migration', () => shared.off(event, listener), 15);
    shared.on(event, listener);
  });
  const events = new Proxy(shared, {
    get(target, key) {
      if (key === 'on') return on;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  let queue: RequestQueue;
  services.getEventManager = () => events;
  try { queue = await run(() => RequestQueue.open()); }
  finally { services.getEventManager = getEvents; }
  checkAbort(signal);

  // Bind the same locator for construction, dispatch and teardown. Passing
  // storageBackend or logger to BasicCrawler would create a second locator.
  const crawler = owner.own('crawler', run(() => create(queue)), value => value.destroy(), 10);
  bindMethodsToServiceLocator(services, crawler);
  return crawler;
}
