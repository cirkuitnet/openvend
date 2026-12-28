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

/// The browser keeps the clipboard to itself: over plain HTTP, or because the person said no.
class ClipboardRefused implements Exception {
  const ClipboardRefused();
}

/// The text on the clipboard, or null when there is none.
Future<String?> readClipboard() async {
  try {
    return (await Clipboard.getData(Clipboard.kTextPlain))?.text;
  } on PlatformException {
    throw const ClipboardRefused();
  }
}
