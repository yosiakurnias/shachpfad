export default class R { onTestEnd(t, r) { for (const a of t.annotations.concat(r.annotations||[])) console.log(`[${t.parent.project().name}] ${t.title} :: ${a.type} = ${a.description}`); } }
