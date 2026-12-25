// Gives the dashboard's event stream to the fake that a suite installs as
// `EventSource`. Use: vi.mock('../src/ui/lib/nodeEventStream.js', () => import('./helpers/event-source-stream.js'));
export const openNodeEventStream = (url: string) => new (globalThis as any).EventSource(url);
