import 'package:flutter/services.dart';

import 'clipboard_stub.dart' if (dart.library.js_interop) 'clipboard_web.dart';
import 'errors.dart';

/// Copy text. Browsers offer the clipboard API only over HTTPS, and many home servers run on
/// plain HTTP, so fall back to the old way there.
Future<void> copyText(String text) async {
  try {
    await Clipboard.setData(ClipboardData(text: text));
  } on PlatformException {
    if (!copyWithoutClipboardApi(text)) {
      throw const UserError("The browser didn't allow copying. Select the text and copy it yourself.");
    }
  }
}
