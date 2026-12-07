-- 0026_nexd_click_cta.sql — gives every NEXD link that exists the click-out CTA its clicks are
-- written to, so NEXD clicks are stored at all. Data only: no table, column, key, index, function
-- or grant changes. Asked for on 2026-12-06, to compare NEXD and Zeus clicks in the frontend.
--
-- WHY. A NEXD link stored no clicks. RFC-003 §2 and the seed row of external.source_metric
-- ('nexd', 'cta_counter': events "CTR [...]" via event_map) plan them as mapped events, and no
-- mapping can be written ahead: a creative names its own click events.
--
-- WHAT A NEXD CLICK IS (decided 2026-12-07): the creative's own click-out events, every event
-- whose name begins with `user-clicktag` (`user-clicktag [cta]`, `user-clicktag [cta-card-1]`,
-- `user-clicktag [cta-final]`, …), added up per creative and day. A creative of ours sends one
-- whenever a button of its outcome opens the landing page; the name in the brackets is its own.
-- NEXD's own count of click-outs (`performance[].ctr.value`, and its `CTR [...]` events) is not
-- stored. Read on 2026-12-07 over the 251 NEXD creatives linked on staging, 1 September to
-- 5 December: 191 have clicks as NEXD counts them. 105 of those send `user-clicktag` events: on
-- 83 the two numbers are within 2%, on 15 more within 10%, and on 7 the events count well above
-- NEXD (the four of Rauch Cafemio 1.5 to 2.4 times, the two of AKB 1.2 times, one with 11 against
-- 5). The other 86 send none and so store no click: 65 older creatives of Tchibo Always-On built
-- from NEXD's templates (`CTR [item1]`, `CTR [First media]`), 20 of EVN (`user-interaction
-- [cta]`) and one of NLB. A run names them in a warning.
--
-- WHERE THIS DIFFERS FROM THE RFCS (which stay verbatim; this header is the record): a NEXD link's
-- clicks are not NEXD's `CTR [...]` events through the event map. The link's config names the CTA
-- (`clickthrough_cta_id`, as a Zeus link's does) and the connector writes the `user-clicktag`
-- events to it by their beginning, which the event map (exact names) cannot say. With the key
-- set, neither they nor the `CTR…` events are mapped or queued as unmapped. The seed row's
-- description of ('nexd', 'cta_counter') is left as it is.
--
-- WHAT IT DOES. The setup presets (src/modules/campaigns/presets.ts) give every NEXD link made
-- from now on the CTA and the config key. This gives them to the links made before:
--
--   1. analytics.cta ('clickthrough', 'Click-out') for every campaign that has a NEXD link. It is
--      the CTA a Zeus link of the same campaign already writes to: one definition per campaign,
--      one series per source (analytics.cta_clicks is keyed by source). An existing row is kept.
--   2. `clickthrough_cta_id` in the config of every NEXD link that has none. A link that names
--      one keeps it.
--
-- It must be here and not in a script: PUT /campaigns/:id/platforms/nexd refuses a request whose
-- config differs from the stored one once the link has data (409 platform_has_data), so without
-- this no existing NEXD link could take another creative.
--
-- It writes no analytics row. The days already stored get their clicks when the link is synced
-- over them again (POST /sync/links/:linkId/run with from and to); the nightly lookback fills the
-- last days by itself.
--
-- DEPLOY ORDER. The service before this change refuses a NEXD link config with a key it does not
-- know, so between this migration and the new service a NEXD sync fails (and is retried by the
-- next nightly run). Rolling the service back past this change means taking the key out again:
--   UPDATE external.campaign_link SET config = config - 'clickthrough_cta_id' WHERE source_id = 'nexd';

INSERT INTO analytics.cta (campaign_id, cta_id, name)
SELECT DISTINCT l.campaign_id, 'clickthrough', 'Click-out'
  FROM external.campaign_link l
 WHERE l.source_id = 'nexd'
    ON CONFLICT (campaign_id, cta_id) DO NOTHING;

UPDATE external.campaign_link
   SET config = config || jsonb_build_object('clickthrough_cta_id', 'clickthrough'),
       updated_at = now()
 WHERE source_id = 'nexd'
   AND NOT (config ? 'clickthrough_cta_id');
