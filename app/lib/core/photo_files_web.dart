import 'package:flutter/painting.dart';

/// The browser keeps photos by itself.
ImageProvider ownPhoto(Uri uri, Map<String, String> headers) =>
    NetworkImage('$uri', headers: headers, webHtmlElementStrategy: WebHtmlElementStrategy.never);

Future<void> forgetPhotos() async {}
