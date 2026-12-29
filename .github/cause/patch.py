# patch.py DIR: adds reporting lines to three of Blazegraph's classes, as downloaded into DIR. They change nothing that the classes do.
import sys, os
D = sys.argv[1]
def edit(name, pairs):
    p = os.path.join(D, name); s = open(p, encoding='utf8').read()
    for a, b in pairs:
        if s.count(a) != 1: sys.exit(f'{name}: {s.count(a)} times: {a[:80]}')
        s = s.replace(a, b)
    open(p, 'w', encoding='utf8').write(s)
edit('Var.java', [
 ('    static public Var var(final String name) {', '''    private static final java.util.concurrent.ConcurrentHashMap<String, java.lang.ref.WeakReference<Var>> SEEN = new java.util.concurrent.ConcurrentHashMap<String, java.lang.ref.WeakReference<Var>>();
    public static String at(final Object o) { return System.identityHashCode(o) + " " + Thread.currentThread().getName().replaceAll("[^A-Za-z0-9.-]+", "_") + " " + (System.nanoTime() / 1000 % 100000000L); }
    static public Var var(final String name) {
        final Var v = var0(name);
        final java.lang.ref.WeakReference<Var> old = SEEN.put(name, new java.lang.ref.WeakReference<Var>(v));
        final Var before = old == null ? null : old.get();
        if (before != null && before != v) { System.out.println("TRACE two-objects " + name + " first=" + System.identityHashCode(before) + " now=" + at(v)); new Throwable("TRACE two-objects " + name).printStackTrace(System.out); }
        return v;
    }
    static private Var var0(final String name) {'''),
 ('final Var<?> tmp = vars.putIfAbsent(name, var = new Var(name));', 'final Var<?> tmp = vars.putIfAbsent(name, var = new Var(name)); if (name.length() < 9) System.out.println("TRACE new " + name + " " + at(tmp == null ? var : tmp) + (tmp == null ? "" : " (kept the other)"));'),
])
edit('ConcurrentWeakValueCache.java', [
 ('                removeMapEntry(k);\n', '''                final WeakReference<V> gone = removeMapEntry(k);
                if (gone != ref) System.out.println("TRACE removed-renewed " + k + " " + (gone == null ? "gone already" : "alive=" + (gone.get() != null)) + " " + Thread.currentThread().getName() + " " + (System.nanoTime() / 1000 % 100000000L));
'''),
])
s = open(os.path.join(D, 'ListBindingSet.java'), encoding='utf8').read()
a = '''    private List<E> copy(final List<E> src, final IVariable[] variablesToKeep) {
'''
assert s.count(a) == 1
s = s.replace(a, a + '''
		if (variablesToKeep != null) for (IVariable<?> x : variablesToKeep) {
			if (x == null || x.getName().length() > 8) continue;
			E same = null; boolean there = false;
			for (E e : src) { if (e.var == x) there = true; else if (e.var.equals(x)) same = e; }
			if (!there) { System.out.println("TRACE " + (same == null ? "not-in-row " : "other-object ") + x + " keep=" + Var.at(x) + (same == null ? "" : " row=" + System.identityHashCode(same.var)) + " row has " + src); new Throwable("TRACE copy " + x).printStackTrace(System.out); }
		}
''')
open(os.path.join(D, 'ListBindingSet.java'), 'w', encoding='utf8').write(s)
