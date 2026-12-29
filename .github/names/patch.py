# patch.py DIR: adds one report to Blazegraph's class for the names of a query, as downloaded into DIR: when a name gets a second object
# while the first one is in use. It changes nothing that the class does.
import sys, os
p = os.path.join(sys.argv[1], 'Var.java'); s = open(p, encoding='utf8').read()
a = '    static public Var var(final String name) {'
if s.count(a) != 1: sys.exit('Var.java looks different')
s = s.replace(a, '''    private static final java.util.concurrent.ConcurrentHashMap<String, java.lang.ref.WeakReference<Var>> SEEN = new java.util.concurrent.ConcurrentHashMap<String, java.lang.ref.WeakReference<Var>>();
    private static final java.util.concurrent.atomic.AtomicLong LOOKED = new java.util.concurrent.atomic.AtomicLong(), AFRESH = new java.util.concurrent.atomic.AtomicLong(), TWICE = new java.util.concurrent.atomic.AtomicLong();
    private static final long BEGAN = System.currentTimeMillis();
    static public Var var(final String name) {
        final Var v = var0(name);
        final java.lang.ref.WeakReference<Var> old = SEEN.put(name, new java.lang.ref.WeakReference<Var>(v));
        final Var before = old == null ? null : old.get();
        if (before != v) AFRESH.incrementAndGet();
        if (before != null && before != v && TWICE.incrementAndGet() < 500) System.out.println("TRACE two-objects " + name + " after " + (System.currentTimeMillis() - BEGAN) / 1000 + " s, look-up " + LOOKED.get());
        if (LOOKED.incrementAndGet() % 100000 == 0) System.out.println("TRACE so far: " + LOOKED.get() + " look-ups, " + AFRESH.get() + " new objects, " + TWICE.get() + " second ones, after " + (System.currentTimeMillis() - BEGAN) / 1000 + " s");
        return v;
    }
    static private Var var0(final String name) {''')
open(p, 'w', encoding='utf8').write(s)
