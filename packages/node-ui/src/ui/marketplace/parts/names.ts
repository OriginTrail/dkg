// A service's name wherever a page shows one: a call service's own (a saved
// query's or a program's), a model's from its URN.
import type { Service } from '../api/types.js';
import { modelName } from '../amounts.js';

export const serviceName = (s: Pick<Service, 'label' | 'call'> | undefined, fallback = ''): string => (s ? s.call?.name ?? modelName(s.label) : fallback);

/** The name of the service `id` among `services`; `fallback` (by default the id, read as a URN) when they lack it. */
export const nameIn = (services: Service[] | undefined, id: string, fallback?: string): string =>
  serviceName(services?.find((s) => s.serviceId === id), fallback ?? modelName(id));
