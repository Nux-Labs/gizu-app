// CloudFront Functions (cloudfront-js-2.0), viewer request.
// The brand kit is a single page served at the root.
// /              -> unchanged (default_root_object serves index.html)
// /brand, /x/    -> 301 to / (old gizu.io/brand links, typos)
// /assets/x.js   -> unchanged (has a file extension)
function handler(event) {
  var request = event.request;
  var uri = request.uri;
  if (uri === '/' || uri.lastIndexOf('.') > uri.lastIndexOf('/')) {
    return request;
  }
  return {
    statusCode: 301,
    statusDescription: 'Moved Permanently',
    headers: { location: { value: '/' }, 'cache-control': { value: 'public, max-age=3600' } },
  };
}
