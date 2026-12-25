import { describe, expect, it } from 'vitest';
import { isThisComputer } from '../src/this-computer.js';

const address = (family: 'IPv4' | 'IPv6', value: string, scopeid = 0) => ({
  address: value, netmask: '', mac: '', internal: false, cidr: null, ...(family === 'IPv6' ? { family, scopeid } : { family }),
}) as import('node:os').NetworkInterfaceInfo;
const interfaces = () => ({
  en0: [address('IPv4', '192.0.2.44'), address('IPv6', 'fe80::44', 4), address('IPv6', '2001:db8::44')],
  gone: undefined,
});
const check = (url: string) => isThisComputer(url, interfaces);

describe('isThisComputer', () => {
  it.each([
    'http://localhost:9200', 'https://LOCALHOST', 'http://127.0.0.1:1', 'http://127.8.9.10', 'http://[::1]:9200',
    'http://0.0.0.0:9200', 'http://[::]:9200',
    'http://192.0.2.44:9200', 'https://192.0.2.44', 'http://user@192.0.2.44:1/path',
    'http://[2001:db8::44]:9200', 'http://[2001:DB8:0:0::44]:9200',
  ])('%s is', (url) => expect(check(url)).toBe(true));

  it.each([
    'http://192.0.2.45:9200', 'http://192.0.2.4:9200', 'http://[2001:db8::45]:9200',
    // Link-local addresses are unique on one link only.
    'http://[fe80::44]:9200', 'http://[fe80::44%25en0]:9200',
    // Names are not looked up, whatever they contain.
    'http://node.example:9200', 'http://192.0.2.44.example.com:9200', 'http://localhost.example.com', 'http://192.0.2.44@example.com',
    'ftp://192.0.2.44', '192.0.2.44:9200', 'not-a-url', '',
  ])('%j is not', (url) => expect(check(url)).toBe(false));

  it('knows the fixed addresses where the system does not list its interfaces', () => {
    const refused = () => { throw new Error('not permitted'); };
    expect(isThisComputer('http://127.0.0.1:9200', refused)).toBe(true);
    expect(isThisComputer('http://192.0.2.44:9200', refused)).toBe(false);
  });

  it('asks the system by default', () => expect(isThisComputer('http://node.example:9200')).toBe(false));
});
