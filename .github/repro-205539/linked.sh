#!/usr/bin/env bash
# Disposable Linux Actions runner, isolated pgvector service and a built OpenClaw checkout.
set -euo pipefail
umask 077
exec python3 -u - <<'PY'
import hashlib, json, os, pathlib, re, sqlite3, subprocess, tempfile, urllib.parse
from contextlib import closing
from pathlib import Path

mode = os.environ["PROOF_MODE"]
assert mode in ("before", "candidate")
assert os.environ.get("GITHUB_ACTIONS") == "true"
assert os.environ["PGHOST"] in ("localhost", "127.0.0.1")
cli = Path(os.environ.get("CANDIDATE_CLI", "dist/index.js")).resolve(strict=True)
seed = Path(os.environ.get("SEED_CLI", cli)).resolve(strict=True)
root = Path(tempfile.mkdtemp(prefix="receipt-205539-", dir=os.environ["RUNNER_TEMP"]))
state = root / ".openclaw"
workspace = state / "workspace"
plugin_id = "receipt-embed"
plugin = root / plugin_id
marker = root / "plugin-evaluated"
asset = plugin / "native.bin"
sqlite = state / "state/openclaw.sqlite"
config = state / "openclaw.json"
prefix = "proof_" + os.urandom(5).hex()
quote = lambda value: urllib.parse.quote(value, safe="")
dsn = "postgresql://{}:{}@{}:{}/{}?sslmode=disable".format(
    quote(os.environ["PGUSER"]), quote(os.environ["PGPASSWORD"]),
    os.environ["PGHOST"], int(os.environ["PGPORT"]), quote(os.environ["PGDATABASE"]))
env = {k: os.environ[k] for k in ("PATH","LANG","NODE_OPTIONS","CI") if k in os.environ}
env.update(HOME=str(root), OPENCLAW_HOME=str(root), OPENCLAW_STATE_DIR=str(state),
           OPENCLAW_CONFIG_PATH=str(config), OPENCLAW_DATABASE_DSN=dsn, NO_COLOR="1",
           XDG_CONFIG_HOME=str(root/"config"), XDG_CACHE_HOME=str(root/"cache"))
def sql(statement):
    return subprocess.run(["psql","-X","-qAt","-v","ON_ERROR_STOP=1","-c",statement],
                          text=True, check=True, stdout=subprocess.PIPE).stdout.strip()
sql("CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public; "
    "CREATE EXTENSION IF NOT EXISTS unaccent WITH SCHEMA public; "
    "CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;")
print("mode",mode,"PostgreSQL",sql("SHOW server_version"),"upgrade",seed != cli)
def run(executable, *args, missing=False, strict=True):
    marker.unlink(missing_ok=True)
    command_env = dict(env)
    if missing:
        del command_env["OPENCLAW_DATABASE_DSN"]
    result = subprocess.run(["node",str(executable),*args],env=command_env,cwd=root,
        stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True,timeout=300)
    output = result.stdout.replace(dsn,"<dsn>").replace(os.environ["PGPASSWORD"],"<password>")
    output = re.sub(r"postgres(?:ql)?://\S+", "<dsn>",output)
    warnings = output.count("Plugin source receipt was not recorded")
    print(" ".join(args), "exit",result.returncode,"receiptWarnings",warnings,
          "evaluated",marker.exists(), "noDSN",missing)
    if result.returncode != 0 or warnings:
        print(output[-1950:])
    if strict and result.returncode != 0:
        raise RuntimeError("CLI failed: "+" ".join(args))
    return result.returncode, warnings, output

workspace.mkdir(parents=True)
plugin.mkdir(parents=True)
(workspace/"MEMORY.md").write_text("# Field notes\n\nThe cyan observatory records the pulse of the tidal beacon.\n")
def write_json(path, data):
    path.write_text(json.dumps(data,indent=2)+"\n")
write_json(plugin/"package.json", {"name":plugin_id,"type":"module","version":"1.0.0",
    "openclaw":{"extensions":["./index.js"]}})
write_json(plugin/"openclaw.plugin.json", {"id":plugin_id, "name":"Local fixture embeddings",
    "contracts":{"embeddingProviders":[plugin_id]}, "configSchema":{"type":"object","properties":{}}})
(plugin/"index.js").write_text('import {writeFileSync} from "node:fs";\nwriteFileSync('+
    json.dumps(str(marker))+', "1");\n'+"""
const id = "receipt-embed";
const model = "receipt-fixture";
const vector = () => [0.8, 0.6, 0, 0];
export default {
  id, name: "Local fixture embeddings",
  register(api) {
    api.registerEmbeddingProvider({
      id, transport: "local", defaultModel: model,
      create: async () => ({provider: {id, model, dimensions: 4,
        embed: async () => vector(), embedBatch: async rows => rows.map(vector)}})
    });
  }
};
""")
write_json(config, {
    "gateway":{"mode":"local"},
    "agents":{"defaults":{"workspace":str(workspace), "memorySearch":{
        "provider":plugin_id, "model":"receipt-fixture","fallback":"none"}}},
    "plugins":{"enabled":True, "allow":["memory-core",plugin_id], "slots":{"memory":"memory-core"},
               "entries":{"memory-core":{"enabled":True},plugin_id:{"enabled":True}}},
    "database":{"postgres":{"connection":{"source":"env","provider":"default","id":"OPENCLAW_DATABASE_DSN"},
                             "schemaPrefix":prefix}}
})
def mutate(label):
    data = bytes([label]) * (3*1024*1024)
    asset.write_bytes(data)
    return hashlib.sha256(data).hexdigest()
def sqlite_rows(statement):
    with closing(sqlite3.connect(sqlite.as_uri()+"?mode=ro",uri=True)) as db:
        return db.execute(statement).fetchall()
def anchor():
    assert sqlite_rows("SELECT name FROM sqlite_master WHERE type='table'") == [("openclaw_engine_anchor",)], "Unexpected SQLite tables"
    [(engine,schema)] = sqlite_rows("SELECT engine,schema FROM openclaw_engine_anchor")
    assert engine == "postgres" and schema.startswith(prefix+"_") and re.fullmatch("[a-z0-9_]+",schema)
    return schema
install_hashes=set()
def read_receipt(pg):
    read = "SELECT value_json FROM {}config_machine_state WHERE state_key='plugins.installedIndex'"
    if pg:
        raw = sql(read.format('"'+anchor()+'".'))
    else:
        [(raw,)] = sqlite_rows(read.format(""))
    data = json.loads(raw)
    plugins = {p["pluginId"]:p for p in data["index"]["plugins"]}
    assert plugin_id in plugins, ("Missing plugin in installed index",len(plugins))
    install=data["index"]["installRecords"][plugin_id]
    assert install["source"]=="path" and install["installPath"]==str(plugin) and install["sourcePath"]==str(plugin)
    current=plugins[plugin_id]["installRecordHash"]
    assert re.fullmatch("[0-9a-f]{64}", current)
    install_hashes.add(current)
    assert len(install_hashes)==1, "Install identity changed"
    print("Verified --link installation with stable installRecordHash",current)
    receipts = plugins[plugin_id].get("sourceAdmissions") or {}
    hashes = {item["contentHash"] for receipt in receipts.values()
              for path,item in receipt["nativeArtifacts"].items()
              if Path(path).name=="native.bin" and item["sizeBytes"]==asset.stat().st_size}
    return data["revision"],hashes

def probe(executable,pg,label,*args):
    target = "postgres" if pg else "sqlite"
    previous,old_hashes = read_receipt(pg)
    expected = mutate(label)
    assert expected not in old_hashes
    code,warnings,output = run(executable,"memory",*args,strict=False)
    revision,hashes = read_receipt(pg)
    matched = expected in hashes
    print(json.dumps(dict(engine=target, command="memory "+args[0], before=previous, after=revision,
                          newHash=expected, persisted=matched, pluginEvaluated=marker.exists(),
                          receiptWarnings=warnings, exit=code, anchorOnly=pg)))
    if pg and mode=="before":
        if code != 0:
            assert re.search(r"PostgreSQL schema|state.*postgres|plugin source receipt",output,re.I)
        return not matched and (warnings>0 or code!=0)
    assert code==0 and warnings==0 and matched and revision>previous, "Fresh receipt missing or CLI failed"
    return False

mutate(65)
run(seed,"--version")
desired = json.loads(config.read_text())
write_json(config,{"gateway":desired["gateway"], "database":desired["database"]})
run(seed,"plugins","install","--link",str(plugin),"--force","--accept-capabilities")
linked=json.loads(config.read_text())
assert str(plugin) in linked["plugins"]["load"]["paths"]
desired["plugins"]["load"]=linked["plugins"]["load"]
desired["plugins"]["entries"][plugin_id]=linked["plugins"]["entries"].get(plugin_id,{"enabled":True})
desired["hooks"]={"$include":"fixture-hooks.json"}
write_json(state / "fixture-hooks.json",{"enabled":True,"token":os.urandom(24).hex()})
write_json(config,desired)
run(seed,"doctor","--fix","--non-interactive")
run(seed,"plugins","registry","--refresh")
probe(seed,False,66,"index","--force")
probe(seed,False,67,"status")
pre_port = read_receipt(False)
run(seed,"database","port","--to","postgres","--family","state")
print("PostgreSQL state port",anchor(),"SQLite tables=['openclaw_engine_anchor']")
assert pre_port[1] and pre_port[1].issubset(read_receipt(True)[1]), "Seed receipts lost at port"
if seed != cli:
    run(cli,"--version")
    run(cli,"doctor","--fix","--non-interactive")
    assert pre_port[1].issubset(read_receipt(True)[1]), "Seed receipt lost at upgrade"
lost_status = probe(cli,True,68,"status")
lost_index = probe(cli,True,69,"index","--force")
if mode=="before":
    assert lost_status or lost_index, "Did not reproduce lost PostgreSQL receipt"
else:
    last = read_receipt(True)[1]
    code,warnings,_ = run(cli,"memory","status")
    assert warnings==0 and last.issubset(read_receipt(True)[1]), "Receipt lost on fresh CLI read"
    for args in (("config","validate"),("memory","status")):
        code,_,error = run(cli,*args,missing=True,strict=False)
        assert code!=0 and not marker.exists() and re.search(r"SecretRef|DSN|postgres|database\.postgres",error,re.I), "Unresolved DSN guard failed"
    assert last.issubset(read_receipt(True)[1]), "Failed operation changed receipt"
print("RECEIPT_PROOF_OK",mode, "anchorOnly",bool(anchor()))
PY
