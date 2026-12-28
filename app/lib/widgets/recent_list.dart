import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/errors.dart';
import '../core/paged.dart';
import '../theme.dart';
import 'states.dart';

/// The newest first, with older ones loaded when someone gets near the end. Only what is on screen
/// is built.
class RecentList<T> extends StatelessWidget {
  const RecentList({
    super.key,
    required this.value,
    required this.onRetry,
    required this.onMore,
    required this.empty,
    required this.row,
    this.gap,
  });
  final AsyncValue<Recent<T>> value;
  final VoidCallback onRetry;
  final Future<void> Function() onMore;
  final Widget empty;
  final Widget Function(T row) row;

  /// Between rows that are cards of their own. Without it the rows are in one card, with lines.
  final double? gap;

  @override
  Widget build(BuildContext context) => switch (value) {
    AsyncValue(:final value?) when value.rows.isEmpty => SliverToBoxAdapter(child: empty),
    AsyncValue(:final value?) => _rows(context, value),
    AsyncValue(:final error?) => SliverToBoxAdapter(
      child: ErrorState(message: errorText(error), onRetry: onRetry),
    ),
    _ => const SliverToBoxAdapter(child: LoadingState()),
  };

  Widget _rows(BuildContext context, Recent<T> list) {
    final rows = SliverList.separated(
      itemCount: list.rows.length + (list.more ? 1 : 0),
      separatorBuilder: (_, _) => gap == null ? const Divider() : SizedBox(height: gap),
      // The end is built before it is in sight, which starts loading.
      itemBuilder: (_, i) =>
          i < list.rows.length ? row(list.rows[i]) : _End(key: ValueKey(list.rows.length), onMore: onMore),
    );
    return gap != null
        ? rows
        : DecoratedSliver(
            decoration: BoxDecoration(
              color: context.colors.surfaceContainerLowest,
              border: Border.all(color: context.colors.outlineVariant),
              borderRadius: BorderRadius.circular(12),
            ),
            sliver: rows,
          );
  }
}

/// Below the last row while there are more.
class _End extends StatefulWidget {
  const _End({super.key, required this.onMore});
  final Future<void> Function() onMore;

  @override
  State<_End> createState() => _EndState();
}

class _EndState extends State<_End> {
  String? _error;
  Timer? _again;

  @override
  void dispose() {
    _again?.cancel();
    super.dispose();
  }

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => _load());
  }

  Future<void> _load() async {
    if (!mounted) return;
    setState(() => _error = null);
    try {
      await widget.onMore();
      // Still here: the list was being refreshed. With more rows this one makes way for a new one.
      if (mounted) _again = Timer(const Duration(seconds: 1), _load);
    } catch (e) {
      if (mounted) setState(() => _error = errorText(e));
    }
  }

  @override
  Widget build(BuildContext context) => _error == null
      ? const Padding(
          padding: EdgeInsets.all(20),
          child: Center(child: SizedBox.square(dimension: 24, child: CircularProgressIndicator(strokeWidth: 3))),
        )
      : Padding(
          padding: const EdgeInsets.all(16),
          child: ErrorState(message: _error!, onRetry: _load),
        );
}
