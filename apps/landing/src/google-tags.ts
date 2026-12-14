// GA4 is measured directly with gtag.js; GTM is a separate container for later tags.
// Both IDs are public. The snippet does nothing outside the production hosts.
export const googleTags = {
  measurementId: 'G-FRLK3TET4N',
  containerId: 'GTM-WPTT7RH5',
  hosts: ['noscratch.nowly.co.jp', 'slack-terminal.nowly.co.jp'],
};

export const googleTagsSnippet = `(function(w,d,hosts,ga,gtm){if(hosts.indexOf(location.hostname)<0)return;w.dataLayer=w.dataLayer||[];w.gtag=function(){w.dataLayer.push(arguments)};w.gtag('js',new Date());w.gtag('config',ga,{allow_google_signals:false,allow_ad_personalization_signals:false});w.dataLayer.push({'gtm.start':new Date().getTime(),event:'gtm.js'});['https://www.googletagmanager.com/gtag/js?id='+ga,'https://www.googletagmanager.com/gtm.js?id='+gtm].forEach(function(src){var s=d.createElement('script');s.async=true;s.src=src;d.head.appendChild(s)})})(window,document,${JSON.stringify(googleTags.hosts)},${JSON.stringify(googleTags.measurementId)},${JSON.stringify(googleTags.containerId)});`;
