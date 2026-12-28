import 'dart:async';
import 'dart:math';

import 'package:flutter/rendering.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/data.dart';
import '../widgets/states.dart';
import 'item_tiles.dart';
import 'item_view.dart';

/// A sliver with every item a search finds, as rows or as cards. Loads what is near the screen
/// and holds the place of the rest.
class ItemsList extends ConsumerStatefulWidget {
  const ItemsList({
    super.key,
    required this.query,
    required this.items,
    required this.view,
    required this.width,
    required this.scroll,
  });
  final ItemsQuery query;
  final ItemsWindow items;
  final ItemView view;
  final double width;
  final ScrollController scroll;

  @override
  ConsumerState<ItemsList> createState() => _ItemsListState();
}

class _ItemsListState extends ConsumerState<ItemsList> {
  static const _cardWidth = 230.0;
  static const _gapAcross = 12.0;
  static const _gapDown = 16.0;

  final _sliver = GlobalKey();
  Timer? _settle;
  Timer? _again;

  bool get _asRows => widget.view == ItemView.list;
  int get _across => _shape(widget).across;
  double get _line => _shape(widget).line;

  /// How many items are side by side, and how far it is from the top of one line to the next.
  ({int across, double line}) _shape(ItemsList w) {
    if (w.view == ItemView.list) return (across: 1, line: ItemRow.height(context));
    final across = max(1, (w.width / (_cardWidth + _gapAcross)).ceil());
    return (across: across, line: ItemCard.height(context, (w.width - _gapAcross * (across - 1)) / across) + _gapDown);
  }

  @override
  void initState() {
    super.initState();
    widget.scroll.addListener(_look);
    WidgetsBinding.instance.addPostFrameCallback((_) => _look());
  }

  @override
  void didUpdateWidget(ItemsList old) {
    super.didUpdateWidget(old);
    if (old.query == widget.query &&
        (old.view != widget.view || old.width != widget.width || !identical(old.items, widget.items))) {
      _keepPlace(old);
    }
    WidgetsBinding.instance.addPostFrameCallback((_) => _look());
  }

  @override
  void dispose() {
    widget.scroll.removeListener(_look);
    _settle?.cancel();
    _again?.cancel();
    super.dispose();
  }

  /// How far the top of the screen is into the list. Negative while something above it shows.
  double? _into() {
    final sliver = _sliver.currentContext?.findRenderObject();
    if (sliver is! RenderSliver || sliver.geometry == null || !widget.scroll.hasClients) return null;
    return widget.scroll.position.pixels - sliver.constraints.precedingScrollExtent;
  }

  /// Items came or went above, or the lines got another shape: stay with the item at the top of the screen.
  void _keepPlace(ItemsList old) {
    final into = _into();
    final before = _at;
    if (into == null || into <= 0 || before == null || widget.scroll.position.isScrollingNotifier.value) return;
    final item = old.items[before];
    // Moved further than what is loaded: new items come in at the top, so by about as many as there are more.
    final index = item == null
        ? before
        : widget.items.indexOf(item.id) ?? before + max(0, widget.items.total - old.items.total);
    final was = _shape(old);
    final now = _shape(widget);
    // Its line may have been cut off at the top, and stays that way.
    final cut = was == now ? into - before ~/ was.across * was.line : 0.0;
    final to = widget.scroll.position.pixels - into + index ~/ now.across * now.line + cut;
    if ((to - widget.scroll.position.pixels).abs() < 0.5) return;
    // Before this frame is laid out, so nothing jumps.
    widget.scroll.position.correctPixels(to);
    _sliver.currentContext?.findRenderObject()?.markNeedsLayout();
  }

  /// The first item on screen, as of the last look.
  int? _at;

  (int, int)? _range() {
    final into = _into();
    if (into == null || !mounted) return null;
    final last = widget.items.total - 1;
    final first = max(0, into) ~/ _line * _across;
    final end = (max(0, into + widget.scroll.position.viewportDimension) ~/ _line + 1) * _across - 1;
    return (min(first, max(0, last)), min(end, max(0, last)));
  }

  /// Tell what is on screen, and load it once the scrolling slows down.
  void _look() {
    final range = _range();
    if (range == null) return;
    _at = range.$1;
    final missing = ref.read(itemsProvider(widget.query).notifier).onScreen(range.$1, range.$2);
    if (!missing || (_settle?.isActive ?? false)) return;
    _settle = Timer(const Duration(milliseconds: 100), () {
      final now = _range();
      if (now == null) return;
      // Still flying past: don't load what nobody will see.
      if ((now.$1 - range.$1).abs() > ItemsWindow.pageSize) return _look();
      unawaited(_load());
    });
  }

  Future<void> _load() async {
    final ok = await attempt(context, ref.read(itemsProvider(widget.query).notifier).load);
    if (ok || !mounted) return;
    _again?.cancel();
    _again = Timer(const Duration(seconds: 5), _look);
  }

  @override
  Widget build(BuildContext context) {
    final items = widget.items;
    Widget tile(BuildContext context, int i) => switch (items[i]) {
      null => ItemPlaceholder(asRow: _asRows),
      final item => _asRows ? ItemRow(item: item) : ItemCard(item: item),
    };
    if (_asRows) {
      return SliverFixedExtentList.builder(key: _sliver, itemCount: items.total, itemExtent: _line, itemBuilder: tile);
    }
    return SliverGrid.builder(
      key: _sliver,
      gridDelegate: SliverGridDelegateWithFixedCrossAxisCount(
        crossAxisCount: _across,
        mainAxisSpacing: _gapDown,
        crossAxisSpacing: _gapAcross,
        mainAxisExtent: _line - _gapDown,
      ),
      itemCount: items.total,
      itemBuilder: tile,
    );
  }
}
