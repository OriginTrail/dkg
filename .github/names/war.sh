#!/bin/bash
# war.sh IMAGE OUT: puts the reporting class into the image's Blazegraph. Writes OUT/mount.txt: what `docker run -v` needs.
set -eu; IMG=$1; T=$2; here=$(cd "$(dirname "$0")" && pwd); mkdir -p "$T/src" "$T/classes" "$T/lib" "$T/w/WEB-INF"
curl --fail --silent --show-error --location --max-time 120 --retry 3 -o "$T/src/Var.java" https://raw.githubusercontent.com/blazegraph/database/BLAZEGRAPH_RELEASE_2_1_5/bigdata-core/bigdata/src/java/com/bigdata/bop/Var.java
python3 -I "$here/patch.py" "$T/src"
docker run --rm --entrypoint sh "$IMG" -c 'find / \( -name proc -o -name sys \) -prune -o \( -name "*.war" -size +1000k -o -path "*/WEB-INF/lib/*bigdata*.jar" -o -path "*/WEB-INF/lib/*blazegraph*.jar" \) -print 2> /dev/null; java -version 2>&1 | head -2; true' > "$T/found.txt"; cat "$T/found.txt"
war=$(grep '\.war$' "$T/found.txt" | head -1 || true); dir=$(grep 'WEB-INF/lib/' "$T/found.txt" | head -1 | sed 's#/lib/[^/]*$##' || true)
docker create --name copy "$IMG" > /dev/null
if [ -n "$dir" ]; then docker cp "copy:$dir/lib/." "$T/lib/"; docker cp "copy:$dir/classes" "$T/all" 2> /dev/null || mkdir -p "$T/all"
elif [ -n "$war" ]; then docker cp "copy:$war" "$T/app.war"; (cd "$T/lib" && unzip -q -j ../app.war 'WEB-INF/lib/*.jar')
else echo "no Blazegraph found"; exit 1; fi
docker rm copy > /dev/null; ls "$T/lib" | grep -iE "bigdata|blazegraph" | head -5
javac -nowarn --release 8 -encoding UTF-8 -cp "$T/lib/*" -d "$T/classes" "$T/src/Var.java" 2>&1 | grep -v "^Note\|^warning" || true
[ -f "$T/classes/com/bigdata/bop/Var.class" ] || { echo "not compiled"; exit 1; }
if [ -n "$dir" ]; then chmod -R u+rwX "$T/all"; cp -r "$T/classes/." "$T/all/"; chmod -R a+rX "$T/all"; echo "$T/all:$dir/classes" > "$T/mount.txt"
else cp -r "$T/classes" "$T/w/WEB-INF/classes"; (cd "$T/w" && zip -q -r ../app.war WEB-INF/classes); chmod 644 "$T/app.war"; echo "$T/app.war:$war" > "$T/mount.txt"; fi
chmod a+rx "$T"; cat "$T/mount.txt"
