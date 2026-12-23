import 'dart:async';

import 'package:flutter/widgets.dart';

/// Calls [onTick] at an interval while this widget is mounted and the app is on screen, and
/// right away when the app comes back.
class Poll extends StatefulWidget {
  const Poll({super.key, required this.every, required this.onTick, required this.child});
  final Duration every;
  final VoidCallback onTick;
  final Widget child;

  @override
  State<Poll> createState() => _PollState();
}

class _PollState extends State<Poll> {
  late final Timer _timer;
  late final AppLifecycleListener _lifecycle;
  bool _visible = true;

  @override
  void initState() {
    super.initState();
    _timer = Timer.periodic(widget.every, (_) {
      if (_visible) widget.onTick();
    });
    _lifecycle = AppLifecycleListener(
      onHide: () => _visible = false,
      onShow: () {
        _visible = true;
        widget.onTick();
      },
    );
  }

  @override
  void dispose() {
    _timer.cancel();
    _lifecycle.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => widget.child;
}
