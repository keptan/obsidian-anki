export const MODEL_VERSION = 1;
/** Static Anki note models managed by Forge. */
export function modelDefinitions() {
  const css = `/* Forge v${MODEL_VERSION} */
.card{box-sizing:border-box;max-width:760px;margin:0 auto;padding:28px 22px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif;font-size:20px;line-height:1.55;text-align:center;color:#25232a;background:#faf9fc}
.forge-card{width:100%}.forge-content>p:first-child{margin-top:0}.forge-content>p:last-child{margin-bottom:0}
.forge-answer{font-weight:500}.forge-divider{height:1px;border:0;background:#ddd8e5;margin:24px auto;max-width:560px}
.forge-tags{display:flex;flex-wrap:wrap;justify-content:center;gap:6px;margin-top:20px}.forge-tag{display:inline-flex;align-items:center;padding:3px 9px;border-radius:999px;background:#eee8ff;color:#6542a5;font-size:12px;font-weight:650;line-height:1.4}.forge-tag::before{content:"#";opacity:.65}
.forge-source{margin-top:22px;font-size:13px;opacity:.62}.forge-source p{margin:0}.forge-source a{color:inherit}
.card img{display:block;max-width:100%;max-height:70vh;width:auto;height:auto;margin:18px auto;border-radius:8px}
.card pre{overflow-x:auto;margin:18px 0;padding:14px 16px;text-align:left;border-radius:8px;background:#eeeaf2;font-size:14px;line-height:1.45}.card code{font-family:"SFMono-Regular",Consolas,monospace}.card :not(pre)>code{padding:2px 5px;border-radius:4px;background:#eeeaf2;font-size:.85em}
.card blockquote{margin:18px auto;padding:8px 16px;border-left:3px solid #8b6fc0;text-align:left;color:#5f5868}.card ul,.card ol{text-align:left;display:table;margin:16px auto}.card a{color:#6d48ae}.cloze{font-weight:750;color:#7251b5}
.nightMode.card,.night_mode .card{color:#e9e5ee;background:#1f1d23}.nightMode .forge-divider,.night_mode .forge-divider{background:#403b48}.nightMode .forge-tag,.night_mode .forge-tag{background:#382d50;color:#cdb9f5}.nightMode pre,.nightMode :not(pre)>code,.night_mode pre,.night_mode :not(pre)>code{background:#2d2933}.nightMode .cloze,.night_mode .cloze{color:#cbb4fa}
@media(max-width:480px){.card{padding:20px 14px;font-size:18px}.forge-divider{margin:20px auto}}
`;
  const tags = `<div class="forge-tags"><span class="forge-tags-raw">{{Tags}}</span></div><script>(()=>{document.querySelectorAll('.forge-tags:not([data-ready])').forEach(el=>{el.dataset.ready='1';const raw=el.querySelector('.forge-tags-raw');const values=(raw?.textContent||'').trim().split(/\\s+/).filter(Boolean);el.textContent='';values.forEach(value=>{const pill=document.createElement('span');pill.className='forge-tag';pill.textContent=value;el.appendChild(pill)});if(!values.length)el.remove()})})()</script>`;
  const basicFront = `<main class="forge-card"><section class="forge-content forge-question">{{Front}}</section>${tags}</main>`;
  const basicBack = `<main class="forge-card"><section class="forge-content forge-question">{{Front}}</section><hr class="forge-divider"><section class="forge-content forge-answer">{{Back}}</section>${tags}<footer class="forge-source">{{Extra}}</footer></main>`;
  const reverseFront = `<main class="forge-card"><section class="forge-content forge-question">{{Back}}</section>${tags}</main>`;
  const reverseBack = `<main class="forge-card"><section class="forge-content forge-question">{{Back}}</section><hr class="forge-divider"><section class="forge-content forge-answer">{{Front}}</section>${tags}<footer class="forge-source">{{Extra}}</footer></main>`;
  const clozeFront = `<main class="forge-card"><section class="forge-content forge-question">{{cloze:Cloze}}</section>${tags}</main>`;
  const clozeBack = `<main class="forge-card"><section class="forge-content forge-answer">{{cloze:Cloze}}</section>${tags}<footer class="forge-source">{{Extra}}</footer></main>`;
  const definitions = [
    {
      modelName: "Anki Forge Basic",
      inOrderFields: ["Front", "Back", "Extra", "ForgeKey"],
      css,
      cardTemplates: [
        { Name: "Front / Back", Front: basicFront, Back: basicBack },
      ],
    },
    {
      modelName: "Anki Forge Basic (reversed)",
      inOrderFields: ["Front", "Back", "Extra", "ForgeKey"],
      css,
      cardTemplates: [
        { Name: "Front / Back", Front: basicFront, Back: basicBack },
        { Name: "Back / Front", Front: reverseFront, Back: reverseBack },
      ],
    },
    {
      modelName: "Anki Forge Cloze",
      inOrderFields: ["Cloze", "Extra", "ForgeKey"],
      css,
      isCloze: true,
      cardTemplates: [{ Name: "Cloze", Front: clozeFront, Back: clozeBack }],
    },
  ];
  return { definitions, css };
}
