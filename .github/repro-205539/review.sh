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
plugin = state / "extensions" / plugin_id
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
def run(executable, *args, missing=False, offline=False, strict=True):
    marker.unlink(missing_ok=True)
    command_env = dict(env)
    if offline:
        command_env["OPENCLAW_DATABASE_DSN"]="postgresql://placeholder:hidden-fixture-value@127.0.0.1:1/proof?connect_timeout=2"
    if missing:
        del command_env["OPENCLAW_DATABASE_DSN"]
    result = subprocess.run(["node",str(executable),*args],env=command_env,cwd=root,
        stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True,timeout=300)
    assert "hidden-fixture-value" not in result.stdout and dsn not in result.stdout, "DSN leaked"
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
    api.registerCli(({program}) => { program.command("prepared").description("Synthetic prepared command").action(() => {}); },{commands:["prepared"]});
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
def read_receipt(pg):
    read = "SELECT value_json FROM {}config_machine_state WHERE state_key='plugins.installedIndex'"
    if pg:
        raw = sql(read.format('"'+anchor()+'".'))
    else:
        [(raw,)] = sqlite_rows(read.format(""))
    data = json.loads(raw)
    plugins = {p["pluginId"]:p for p in data["index"]["plugins"]}
    assert plugin_id in plugins, ("Missing plugin in installed index",len(plugins))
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
last = read_receipt(True)[1]
cases=[]
def check(label, condition, output):
    print("REVIEW_CHECK", label, "OK" if condition else "FAIL", "evaluated", marker.exists(), "sample", repr(output[:250]))
    if not condition:
        cases.append(label)
import socket, threading
original = config.read_bytes()
settings = json.loads(original)
settings["plugins"]={"enabled":False}
settings["agents"]={"defaults":{"workspace":str(workspace)}}
fixtureManifest = plugin/"openclaw.plugin.json"
oldManifest = fixtureManifest.read_bytes()
manifest = json.loads(oldManifest)
manifest["cliCommands"] = [{"name":"memory","description":"Memory","hasSubcommands":True}]
write_json(fixtureManifest,manifest)
for profile in ("disabled","other-root"):
    if profile=="other-root":
        settings["plugins"]={"enabled":True,"allow":[plugin_id],"entries":{plugin_id:{"enabled":True}}}
    write_json(config,settings)
    with socket.socket() as server:
        server.bind(("127.0.0.1",0))
        server.listen()
        server.settimeout(0.25)
        connected=threading.Event()
        done=threading.Event()
        def observe():
            while not done.is_set():
                try:
                    sock,_=server.accept()
                    connected.set()
                    sock.close()
                except TimeoutError:
                    continue
        listener=threading.Thread(target=observe,daemon=True)
        listener.start()
        env["OPENCLAW_DATABASE_DSN"]=f"postgresql://placeholder:hidden-fixture-value@127.0.0.1:{server.getsockname()[1]}/proof"
        code,_,out=run(cli,"skills","--help",strict=False)
        done.set()
        listener.join()
        env["OPENCLAW_DATABASE_DSN"]=dsn
        print("PLUGIN_DB_CONNECTION",profile, connected.is_set())
        check("skills-no-dial-"+profile,not marker.exists() and code==0 and "Usage:" in out and "skills" in out and not connected.is_set(),out)
fixtureManifest.write_bytes(oldManifest)
config.write_bytes(original)
code,_,out=run(cli,"skills","--help",offline=True,strict=False)
check("skills-offline",code==0 and "skills" in out and "--help" in out and not marker.exists(),out)
code,_,out=run(cli,"memory","status",offline=True,strict=False)
check("activation-offline",code!=0 and not marker.exists(),out)
for args in [("prepared","--help"), ("memory","status")]:
    code,_,out=run(cli,*args,missing=True,strict=False)
    check(args[0]+"-unset",code!=0 and "OPENCLAW_DATABASE_DSN" in out and "unknown command" not in out.lower() and not marker.exists(),out)
code,_,out=run(cli,"prepared","--help",strict=False)
check("legacy-present",code==0 and "Synthetic prepared command" in out and marker.exists(),out)
assert last.issubset(read_receipt(True)[1]), "Receipt changed"
# Model the same package layout as a managed install, without load.paths.
setup = '''
import { writeManagedNpmPlugin } from "./src/plugins/test-helpers/managed-npm-plugin.ts";
const dir = writeManagedNpmPlugin({stateDir: process.argv[1], packageName:"@fixture/managed-legacy",pluginId:"managed-legacy",version:"1.0.0"});
console.log(dir);
'''
project=Path(subprocess.check_output(["node","--import","tsx","--input-type=module","-e",setup,str(state)],text=True).strip().splitlines()[-1])
assert project.is_relative_to(state / "npm" / "projects")
(project/"dist/index.js").write_text('require("node:fs").writeFileSync('+json.dumps(str(marker))+',"1");\nmodule.exports={id:"managed-legacy",register(api){api.registerCli(()=>{},{commands:["prepared"]})}};')
settings["plugins"]={"enabled":True,"allow":["managed-legacy"]}
write_json(config,settings)
code,_,out=run(cli,"prepared","--help",missing=True,strict=False)
check("managed-npm-unset",code!=0 and "OPENCLAW_DATABASE_DSN" in out and "unknown command" not in out.lower() and not marker.exists(),out)
config.write_bytes(original)
# Admission failure on this job's disposable instance only.
schema=anchor()
sql('CREATE TABLE "'+schema+'".fixture_drift (fixture_value TEXT)')
code,_,out=run(cli,"memory","status",strict=False)
check("schema-recovery",code!=0 and "compatible OpenClaw binary" in out and "anchor" in out and not marker.exists(),out)
with closing(sqlite3.connect(sqlite)) as db:
    db.execute("INSERT INTO openclaw_engine_anchor SELECT * FROM openclaw_engine_anchor")
    db.commit()
assert sqlite_rows("SELECT COUNT(*) FROM openclaw_engine_anchor")==[(2,)]
code,_,out=run(cli,"memory","status",strict=False)
check("anchor-recovery",code!=0 and "restore a matching backup" in out.lower() and not marker.exists(),out)
assert not cases, cases
print("CLI_HELP_PROOF_OK")
PY
