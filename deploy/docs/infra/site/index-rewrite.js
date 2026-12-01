// CloudFront Functions (cloudfront-js-2.0), viewer request.
// /            -> /index.html (also covered by default_root_object)
// /privacy     -> /privacy/index.html
// /privacy/    -> /privacy/index.html
// /assets/x.js -> unchanged (has a file extension)
function handler(event) {
  var request = event.request;
  var uri = request.uri;
  if (uri.endsWith('/')) {
    request.uri = uri + 'index.html';
  } else if (uri.lastIndexOf('.') <= uri.lastIndexOf('/')) {
    request.uri = uri + '/index.html';
  }
  return request;
}
