# House rendering

The web viewer uses React Three Fiber with demand rendering. Three.js draws the immutable model,
placement meshes, clipping planes, highlights and overlays. HTML labels and the CSS background
stay outside the 3D framebuffer. A screenshot composites them locally after a fresh render.

## Where the time went

The former lighting interceptor walked every visible drawable on every frame, serialized its
materials and geometry, recomputed bounds and embedded the scene string again in every light
group's cache key. It also sent the whole scene through offscreen buffers even if no local lamp
was on. The model's large flat surfaces and near-uniform roughness provided few visual cues at
room scale. A separate texture or dynamic shadow pass for each surface would magnify both costs.

| Work | When it happens now |
| --- | --- |
| Light lookup and surface preparation | On relevant Home Assistant changes, scene changes and light settings. Unrelated sensor events leave the light pool alone. |
| No local lights or a single active group | Ordinary daylight draw including all active lights within the hardware limit. No HDR copy or combine draws. |
| Multiple groups | Daylight and the first active group share one draw of the scene. The remaining groups use additive linear light and preserve the original alpha. |
| Camera movement | A 0.75 resolution multiplier on each axis shades about 44% fewer pixels. The viewer skips relief, offscreen multisampling and writing screen caches until 180 ms of stillness. |
| Additional light groups at rest | Reuse unchanged contributions up to 96 MiB of cached colour. A larger frame streams the excess through scratch space. Scratch, depth, MSAA, shadow maps and accumulation storage are additional. |
| Local shadows | Changing a caster checks its previous and current bounds against the light ranges. Camera, tint and brightness leave depth intact. |
| Sun shadow | Project the site bounds and explosion allowance into light space. Tighter coverage improves texel density at the same map size. |

`BatchState` compares numeric values and object references in reusable records. The code checks
mutable values such as clipping constants, material colours, instance versions and texture
transforms independently of Three's material version. If a custom shader changes its visible
output through a new private uniform, include the value in the cache inputs or bump the source
material version. Local light ranges also bound a conservative scissor rectangle. When the box
crosses the near plane the renderer uses the full viewport. Off-range surfaces still supply depth.

## Opening the house and changing floors

The package check runs alongside the lazy canvas download. Once the manifest passes validation,
the browser can preload the authenticated shell files while it waits for the renderer. Labels
and equipment placements load independently. A burst of asset completions triggers one update
of visibility, markers and routes. On slow connections the shell still appears progressively.
The first camera pose is the overview. Later navigation keeps its animations and respects
reduced motion. Floor moves use a shorter smoothing time.

A floor shortcut applies projection and isolation together. A wall cut that changes which
face owns the pick target reuses its geometry while the section height and source faces match.
Direct and unlit materials follow the lifetime of the source material, even if a floor disappears
or the new floor fits a single lighting pass. The variants share the live clipping planes.

The renderer packs emitting fixtures into the fewest passes the hardware limit allows. Full
groups of the same kind use a common shader layout, sorted spatially. A partial group may use
spare, dark slots to round each count above two to the next multiple of four within the limit.
These slots keep their depth maps dirty until they emit again. This avoids drawing six views
for an idle point light. Changes outside a cached spotlight's shadow frustum leave its map
alone. A floor switch applies its visible lights immediately, avoiding a temporary shader for
two sets of fixtures. Home Assistant brightness and colour changes still fade.

## Rendering a moving view

The renderer updates world transforms once for all passes in a frame. A finite spotlight uses
the bounds of its outer cone intersected with its range sphere. The same conservative bounds
limit surface shading, colour-cache copies and compositing. An additional light group entirely
outside the camera skips its draw and copy. Its dirty shadow maps stay pending until needed.
The base draw always runs. Keeping out-of-range surfaces in the depth buffer prevents light
leaking through walls.

When PCF shadows need refreshing, nearby opaque surfaces with the same floor transform and
sidedness share a depth mesh. Each batch copies the original positions and triangle indices
once and follows the floor matrix during explosion. A change to the set of visible members
rebuilds that batch. The normal camera, editing tools and raycasters still see individual
surfaces. Transparent, displaced, shadow-clipped, custom-depth and movable objects keep their
own shadow draws. This relies on Three's WebGL shadow renderer consulting shadow-camera layers.
Layer 30 is reserved for these temporary draws. XR and cameras with custom layers bypass them.
Check layer selection and frustum dispatch when upgrading Three.

World-space boxes on static surfaces reject misses before triangle tests or draw submission.
Picking visits boxes nearest first and stops only after a valid hit beats all remaining boxes.
An opening made by a cutaway can therefore expose another pick target. Hover runs at most once
per frame. Clicks still test the current pointer immediately.

Overlay projection reuses the camera matrix, skips offscreen targets and avoids rewriting
unchanged pixel positions. Occlusion reuses the scene's blocker list across camera poses.
Equipment marker changes update the affected instance ranges. Route geometry survives an
equivalent filter or a palette change, preserving animation progress.

## Materials

The viewer projects metre-scale coordinates from the authored pose at asset load. Horizontal
faces use X and Z. Walls and slopes use a tangent along the contour and a second axis up the
face. Patterns stay attached to the model across cutaways, floor explosion and camera motion.
Shared textures carry brightness in R, roughness in G and two normal slopes in B and A. They use
linear data sampling, mipmaps and up to 8× anisotropy. Each finished surface needs one lookup and
one varying. The tint remains the existing sRGB material colour. A short contact gradient near
the floor of a room wall affects indirect diffuse light only. It approximates some occlusion
at the joint without a screen-space pass.

The first draw uses the finish shader with one shared neutral texel while the full maps decode
at low fetch priority. Map arrival replaces the sampler value in both lighting paths and
invalidates the affected colour cache. Generated PNGs can remain in the private browser cache
for a day. The authenticated house model keeps its separate fingerprint-based cache policy.

`node scripts/make-finish-textures.mjs` regenerates the original patterns and small greyscale
swatches. Keep the per-image repeat counts aligned with `FINISH_REPEATS`. The twelve packed maps
including mip levels use about 14.1 MiB of RGBA8 storage when all are loaded, within the 16 MiB
budget. Each viewer shares one copy per used pattern and owns disposal. Failed downloads leave
the model material in place.

Matte ceramic tile with dark grout shares the standard tile's dimensions, matte faces,
roughness and relief. A floor or wall can select it automatically with the material hint
`ceramic tile, dark grey grout` or `tile-dark-grout`. An `other` surface can opt into pine boards
with the material hint `pine`. Saved finishes take precedence. Automatic choices respect authored
texture maps. Scan references bypass this path.

Phones, Performance mode and browser VR keep the one-sample colour and roughness and omit the
normal reconstruction. Low-detail immersive mode and MR omit the maps. Browser VR skips its
older ground grain when a finish is present. The separate native Quest renderer has its own
material and quality policies.

## Fixture calibration

The server matches a live light's registry identity to a single linked physical device and then
matches manufacturer and product identifiers in `placementLightProfiles.ts`. Renaming equipment
does not determine the profile. A controller code cannot establish its attached lamp output.
The inspector distinguishes estimates. Product data is local at runtime and the browser receives
optical values and a generic product label. The renderer follows the active
[Home Assistant light colour mode](https://developers.home-assistant.io/docs/core/entity/light/).

A diffuse 806 lm reference uses 18 scene intensity units. A 550 cd spot reference uses 55.
Where a warm-white rating is available, the output interpolates from 2,700 K to 4,000 K.
The beam's catalogue angle is the full angle at half intensity. The shader uses a wider outer
cone and penumbra to put that half-intensity point in the right place. Inverse-square attenuation
has a smooth finite cutoff. The cutoff stays fixed through a fade to preserve the depth map.
A strip uses one central detailed source and extends the luminous core and projected patches
along the strip axis. Fixture housings, coloured output, dimmer response, reflected light and the
length of unknown extensions remain estimates. Treat brightness as a visual comparison only.

### Catalogue references

Use product identifiers and verify the photometric variant when extending the catalogue.
The same lamp family can have several beam angles and peak intensities.

| Family | Reference data |
| --- | --- |
| Hue GU10 | [Essential 345 lm](https://www.assets.signify.com/is/content/Signify/Fiche_2189471_engb), [400 lm 34°](https://www.assets.signify.com/is/content/Signify/Fiche_387863_engb), [400 lm 40°](https://www.elgiganten.dk/document/dv_doc_D180001264153/789709/philips-hue-led-pare-gu10-42w.PDF), [350 lm 42°](https://eprel.ec.europa.eu/informationsheet/Fiche_391948_EN.pdf), [43°](https://eprel.lw-cdn.com/media/eprel/lightsources/387862/EN/data.pdf) |
| Hue E27 | [A60 white](https://www.assets.signify.com/is/content/Signify/Fiche_400273_engb), [white ambience](https://www.philips-hue.com/fi-fi/p/hue-white-ambiance-a60-e27-alylamppu-800-2-kpl/8719514328242), [colour ambience](https://www.philips-hue.com/en-gb/p/hue-white-and-color-ambiance-a60---e27-slimme-lamp---800--2-pack-/8719514328365), [LCA001](https://library.powercalc.nl/profiles/signify/lca001), [LCT015](https://library.powercalc.nl/profiles/signify/lct015) |
| Hue E14 | [EPREL](https://eprel.ec.europa.eu/fiches/lightsources/Fiche_387866_EN.pdf), [LTE002](https://library.powercalc.nl/profiles/signify/lte002) |
| Hue room lights | [Being](https://www.assets.signify.com/is/content/PhilipsLighting/Assets/hue/spain/20200219-catalogo-hue.pdf#page=96), [Adore](https://www.assets.signify.com/is/content/Signify/8719514340978-pss-hr_hr), [Adore mirror](https://www.gigantti.fi/document/dv_doc_D1800012550606/350273/philips-hue-adore-seinalamppu-valkoinen-27-w.PDF), [Enrave XL](https://www.philips-hue.com/en-gb/p/hue-white-ambiance-enrave-extra-large-ceiling-lamp/4116131P6) |
| Hue linear lights | [Signe](https://www.crutchfield.com/p_94580248U9/Philips-Hue-White-and-Color-Ambiance-Signe-Floor-Light.html), [Lightstrip Plus](https://www.philips-hue.com/en-gb/p/hue-white-and-color-ambiance-lightstrip-plus-base-v4-2-metre/8718699703424) |
| IKEA | [TRÅDFRI](https://library.powercalc.nl/profiles/ikea/led1935c3), [JETSTRÖM](https://www.ikea.com/gb/en/p/jetstroem-led-ceiling-light-panel-smart-dimmable-white-spectrum-90556028/), [STOFTMOLN](https://www.ikea.com/de/de/p/stoftmoln-decken-wandleuchte-led-smart-kabellos-dimmbar-behagliches-warmweiss-weiss-20510779/), [KAJPLATS](https://www.ikea.com/gb/en/p/kajplats-led-bulb-gu10-470-lm-smart-colour-and-white-spectrum-20611472/) |

## Verification

The Node tests use synthetic assets, Three.js objects and a renderer spy. Measure CPU cost with
a warm scene and identical camera paths, active counts, drawing-buffer sizes and per-pass limits.
Track the median and 95th percentile separately. The renderer spy cannot measure GPU time.
Compare shadow submissions across all six faces of a point light as well as a spotlight and
the sun. Check world-space triangles, winding and visible membership before and after a floor
change. Exercise a dirty light outside the view and then move it back into view.
On a WebGL test machine, compare the same camera at rest and in motion, test transparent PNG
capture, switch lamps and cut walls, and check for shader errors and idle frames. Use
`house-light-batches.spec.ts`, `house-lights.spec.ts` and the House viewer suite.
