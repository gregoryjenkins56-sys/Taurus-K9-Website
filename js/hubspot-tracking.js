/* Loads the HubSpot tracking code only after a visitor chooses Accept all, or Save my choices with
   Analytics or Marketing ticked. Nothing loads before a choice or when only essential cookies are chosen.
   CONSENT is defined in script.js, which loads first. */
(function () {
  const HUBSPOT_ID = '242184033';
  let loaded = false;

  function load() {
    if (loaded) return;
    loaded = true;
    const script = document.createElement('script');
    script.id = 'hs-script-loader';
    script.async = true;
    script.defer = true;
    script.src = 'https://js.hs-scripts.com/' + HUBSPOT_ID + '.js';
    document.body.appendChild(script);
  }

  function allowed() {
    return typeof CONSENT !== 'undefined' && !!(CONSENT.analytics || CONSENT.marketing);
  }

  function onChoice(id) {
    const button = document.getElementById(id);
    if (!button) return;
    // The timeout lets script.js record the choice before it is read here.
    button.addEventListener('click', function () {
      setTimeout(function () { if (allowed()) load(); }, 0);
    });
  }

  onChoice('ckAccept');
  onChoice('ckSave');
})();
