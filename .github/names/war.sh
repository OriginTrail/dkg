#!/bin/bash
# war.sh IMAGE OUT: puts the reporting class into the image's Blazegraph. Writes OUT/mount.txt: what `docker run -v` needs.
set -eu; IMG=$1; T=$2; here=$(cd "$(dirname "$0")" && pwd); mkdir -p "$T/src" "$T/classes" "$T/lib" "$T/w/WEB-INF"
curl --fail --silent --show-error --location --max-time 120 --retry 3 -o "$T/src/Var.java" https://raw.githubusercontent.com/blazegraph/database/BLAZEGRAPH_RELEASE_2_1_5/bigdata-core/bigdata/src/java/com/bigdata/bop/Var.java
python3 -I "$here/patch.py" "$T/src"
war=$(docker run --rm --entrypoint sh "$IMG" -c 'find / -name "*.war" -size +1000k 2> /dev/null | head -1'); [ -n "$war" ]
docker create --name copy "$IMG" > /dev/null; docker cp "copy:$war" "$T/app.war"; docker rm copy > /dev/null
(cd "$T/lib" && unzip -q -j ../app.war 'WEB-INF/lib/*.jar')
javac -nowarn --release 8 -encoding UTF-8 -cp "$T/lib/*" -d "$T/classes" "$T/src/Var.java" 2>&1 | grep -v "^Note\|^warning" || true
[ -f "$T/classes/com/bigdata/bop/Var.class" ]; cp -r "$T/classes" "$T/w/WEB-INF/classes"
(cd "$T/w" && zip -q -r ../app.war WEB-INF/classes); chmod 644 "$T/app.war"; chmod a+rx "$T"; echo "$T/app.war:$war" > "$T/mount.txt"; cat "$T/mount.txt"
