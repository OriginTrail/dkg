import com.bigdata.bop.Var;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.atomic.AtomicLong;

/** Var.var(name) promises one object for a name as long as somebody holds it. Does it keep that? Twice SECONDS THREADS NAMES unique|same */
public class Twice {
  static volatile boolean stop;
  static volatile Object keep;
  public static void main(String[] a) throws Exception {
    final int seconds = Integer.parseInt(a[0]), threads = Integer.parseInt(a[1]), names = Integer.parseInt(a[2]);
    final boolean unique = a[3].equals("unique");
    final AtomicLong calls = new AtomicLong(), twice = new AtomicLong(), ids = new AtomicLong();
    final Thread[] all = new Thread[threads];
    for (int t = 0; t < threads; t++) {
      all[t] = new Thread(() -> {
        while (!stop) {
          String name = "v" + ThreadLocalRandom.current().nextInt(names) + (unique ? "_" + ids.incrementAndGet() : "");
          Var<?> first = Var.var(name);
          for (int i = 0; i < 20; i++) keep = new byte[64];
          for (int use = 0; use < 3; use++) if (Var.var(name) != first) { twice.incrementAndGet(); break; }
          if (first.getName() != name && !first.getName().equals(name)) throw new Error();
          calls.incrementAndGet();
        }
      });
      all[t].start();
    }
    final Thread gc = new Thread(() -> { while (!stop) { System.gc(); try { Thread.sleep(2); } catch (InterruptedException e) { return; } } });
    gc.start();
    Thread.sleep(seconds * 1000L); stop = true; for (Thread t : all) t.join();
    System.out.println("RESULT names " + a[3] + ", " + threads + " threads, " + names + " names: " + twice.get() + " times a second object for a name in use, of " + calls.get());
  }
}
