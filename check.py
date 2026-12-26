from pathlib import Path
import hashlib, subprocess
plugin, = Path('.').glob('*.js')
text = plugin.read_text()
assert text.count(hashlib.sha256(Path('rdisc6').read_bytes()).hexdigest()) == 2
subprocess.run(['node','--check',str(plugin)],check=True)
for key in ['REFRESH','WATCH']:
    shell = text.split('const '+key+'_SH = String.raw`')[1].split('`')[0]
    assert '${' not in shell
    subprocess.run(['sh','-n'],input=shell,text=True,check=True)
    assert all(x not in shell for x in ['route del','route replace','chmod 777','fe80::2'])
