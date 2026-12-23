import 'dart:js_interop';

import 'package:web/web.dart';

bool copyWithoutClipboardApi(String text) {
  final previous = document.activeElement;
  final area = HTMLTextAreaElement()
    ..value = text
    ..readOnly = true
    ..setAttribute('style', 'position:fixed;top:0;left:0;opacity:0');
  document.body!.append(area);
  area.select();
  final copied = document.execCommand('copy');
  area.remove();
  if (previous != null && previous.isA<HTMLElement>()) (previous as HTMLElement).focus();
  return copied;
}
