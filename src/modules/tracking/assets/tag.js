/*! Counts a page visit and its conversion for one campaign. No cookie, no id, no library. */
;(function (window) {
  'use strict'
  var document = window.document
  var FIELDS = 'utm_source utm_medium utm_campaign utm_content utm_term klea_1 klea_2 klea_3'.split(
    ' ',
  )

  try {
    var script =
      document.currentScript ||
      document.querySelector('script[data-campaign][src*="/pages/tag.js"]')
    var campaign = script && script.getAttribute('data-campaign')
    if (!campaign) return
    var language = script.getAttribute('data-language') || ''
    var endpoint = new window.URL('event', script.src).href
    // An element with id="klea" is window.klea too, but inherited: not ours to use.
    var klea = {}.hasOwnProperty.call(window, 'klea') && window.klea
    if (Object(klea) !== klea) klea = window.klea = {}
    var tags = (klea.tags = klea.tags || {})
    if (tags[campaign]) return // the same tag twice counts once
    var calls = (klea.q = Array.isArray(klea.q) ? klea.q : [])
    // A tag added to a loaded page: what other tags have sent is not its own.
    var skip = (document.readyState === 'complete' && calls.sent) || 0
    var key = 'klea:' + campaign
  } catch {
    return
  }

  function send(event, values) {
    var body = {
      campaign_id: campaign,
      event: event,
      language: language,
      referrer: values.referrer,
    }
    for (var i = 0; i < FIELDS.length; i++) body[FIELDS[i]] = values[FIELDS[i]]
    var data = JSON.stringify(body)
    try {
      // A string goes as text/plain: no CORS preflight, and it survives the page closing.
      if (window.navigator.sendBeacon && window.navigator.sendBeacon(endpoint, data)) return
    } catch {
      // fall through to fetch
    }
    try {
      window
        .fetch(endpoint, {
          method: 'POST',
          body: data,
          keepalive: true,
          mode: 'no-cors',
          credentials: 'omit',
          headers: { 'Content-Type': 'text/plain' },
        })
        .catch(function () {})
    } catch {
      // never into the page
    }
  }

  /** This page's URL parameters and referrer, '' for each one missing. */
  function current() {
    var params = new window.URLSearchParams(window.location.search)
    var values = { referrer: document.referrer || '' }
    var tagged = false
    for (var i = 0; i < FIELDS.length; i++) {
      values[FIELDS[i]] = params.get(FIELDS[i]) || ''
      if (values[FIELDS[i]]) tagged = true
    }
    return { values: values, tagged: tagged }
  }

  function kept() {
    try {
      var stored = window.sessionStorage.getItem(key)
      return stored ? JSON.parse(stored) : null
    } catch {
      return null
    }
  }

  function keep(values) {
    try {
      window.sessionStorage.setItem(key, JSON.stringify(values))
    } catch {
      // blocked: a conversion uses the page it happens on
    }
  }

  var visited = false
  var sent = 0

  function visit() {
    var page = current()
    // How the visitor arrived: the landing page, or a newer click with parameters.
    if (page.tagged || !kept()) keep(page.values)
    send('visit', page.values)
    visited = true
    convert()
  }

  /** Sends the conversions called since last time; one without an id is for every campaign. */
  function convert() {
    if (!visited) return
    while (sent < calls.length) {
      var id = calls[sent++]
      if (id && typeof id === 'string' ? id === campaign : sent > skip) {
        send('conversion', kept() || current().values)
      }
    }
    calls.sent = sent
  }
  tags[campaign] = convert

  // A page may hold on to the snippet's conversion(), which pushes: so push sends.
  klea.conversion = calls.push = function (id) {
    calls[calls.length] = id
    Object.keys(tags).forEach(function (name) {
      try {
        tags[name]()
      } catch {
        // never into the page
      }
    })
  }

  try {
    if (document.prerendering) {
      document.addEventListener('prerenderingchange', visit, { once: true })
    } else {
      visit()
    }
  } catch {
    // never into the page
  }
})(window)
