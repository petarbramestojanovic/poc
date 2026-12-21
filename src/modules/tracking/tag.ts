import { readFileSync } from 'node:fs'

// The script a client's page loads with
//
//   <script>TAG_STUB</script>
//   <script async src="https://<service>/pages/tag.js" data-campaign="<app.campaign.id>"></script>
//
// (data-language="de" is optional). The frontend hands out this snippet, so `klea.q` and
// `klea.conversion` are a contract with it and with every page that carries it.
//
// It lives in assets/tag.js as plain browser JavaScript, and is read once, at import time, like the
// SQL files: a missing file fails the boot. The build copies assets/ next to the compiled module
// (scripts/copy-sql.ts). What it does is tested by running these exact bytes against a fake window
// (tests/unit/tracking-tag.test.ts).
//
// On every page load it posts a visit with the page's utm_ and klea_ parameters and the referrer.
// It keeps the values the visitor arrived with in sessionStorage (the tab's own storage, gone when
// the tab closes), and klea.conversion() posts a conversion with them, so a conversion on a later
// page lands on the row of the visit that brought the visitor. The script loads async, so a page may
// call klea.conversion() first: the snippet's first line keeps the call in klea.q, and the script
// sends it after the visit. Nothing else is stored, and nothing identifies the visitor.
//
// klea.conversion() without an id is for every campaign whose tag is on the page. A tag added after
// the page has loaded (a single-page app that shows another campaign's page) leaves out those another
// tag has sent before it came. From then on both tags are there, so such an app names the campaign:
// klea.conversion('<app.campaign.id>').

export const TAG_SCRIPT = readFileSync(new URL('./assets/tag.js', import.meta.url), 'utf8')

/**
 * The snippet's first line, a contract with the frontend that hands it out: it cannot be changed on a
 * page that has it. An element with id="klea" is window.klea too, but not window's own property: it is
 * replaced, while an object the page keeps there only gets what is missing.
 */
export const TAG_STUB =
  "(function(w){var k=w.hasOwnProperty('klea')&&w.klea;if(Object(k)!==k)k=w.klea={};" +
  'if(!Array.isArray(k.q))k.q=[];' +
  "if(typeof k.conversion!='function')k.conversion=function(id){k.q.push(id)}})(window)"
