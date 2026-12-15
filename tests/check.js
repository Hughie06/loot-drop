const path=require('path');
// Answer-matching table + bank property tests live in tests/engine.js.
const engineRun=require('child_process').spawnSync(process.execPath,[path.join(__dirname,'engine.js')],{stdio:'inherit'});
const bank=require(path.join(__dirname,'../worker/bank.json'));
const E=require(path.join(__dirname,'../public/js/engine.js'));
let bad=0; const ids=new Set();
for(const p of bank){ if(ids.has(p.id)){console.log('dup id',p.id);bad++} ids.add(p.id);
  const es=E.compile(p); const seen={};
  for(const e of es) for(const k of e.keys){ if(seen[k]&&seen[k]!==e.name){console.log('collision',p.id,k,seen[k],e.name);bad++} seen[k]=e.name }
  // every name matches itself
  for(const e of es){ const m=E.match(p,e.name,es); if(!m||m.name!==e.name){console.log('selfmatch fail',p.id,e.name,m&&m.name);bad++} }
}
const t=(id,inp)=>{const p=bank.find(x=>x.id===id);const m=E.match(p,inp);return m?m.name+'/'+m.tier:null};
const cases=[['halo-games','halo 4'],['halo-games','Halo 5'],['halo-games','halo'],['pokemon-starters','charmandr'],['pokemon-starters','pokemon'],['final-fantasy-numbered','ff7'],['final-fantasy-numbered','final fantasy 8'],['zelda-games','majoras mask'],['zelda-games','Ocarina of TIme'],['tetris-pieces','j'],['tetris-pieces','square'],['resident-evil-games','resident evil 7'],['resident-evil-games','RE4'],['sf2-fighters','chun li'],['metroid-games','Metroid'],['nintendo-hardware','swich'],['valve-games','Half Life 3']];
for(const [a,b] of cases) console.log(b,'=>',t(a,b));
console.log('prompts',bank.length,'bad',bad);
for(let n=1;n<=5;n++) console.log(n,E.promptsForDay(bank,n).map(p=>p.id).join(','));
console.log('day today',E.dayNumber(new Date(2026,11,12)), E.dayNumber(new Date(2026,11,13)));
if(E.dayNumber(new Date(2026,11,12))!==1){console.log('dayNumber launch wrong');bad++}
if(bad||engineRun.status!==0){console.log('CHECK FAILED');process.exit(1)}
console.log('check ok');
