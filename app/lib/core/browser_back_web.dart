import 'dart:js_interop';

import 'package:flutter/foundation.dart';
import 'package:web/web.dart';

/// While something without an address of its own covers the page, the browser's back button closes
/// that, and not the page under it.
class BrowserBack {
  BrowserBack(this.onBack) {
    // One more step in the history, for the back button to use up.
    window.history.pushState(window.history.state, '', window.location.href);
    window.addEventListener('popstate', _listener, _first);
  }
  final VoidCallback onBack;
  late final _listener = _popped.toJS;

  /// Ahead of Flutter, which would go to the page before.
  static final _first = true.toJS;
  bool _done = false;

  void _popped(Event e) {
    e.stopImmediatePropagation();
    left();
    if (_done) return;
    _done = true;
    onBack();
  }

  /// Closed in another way: takes back that step.
  void done() {
    if (_done) return;
    _done = true;
    window.history.back();
  }

  /// The page under it changed, so the history has moved on.
  void left() => window.removeEventListener('popstate', _listener, _first);
}
