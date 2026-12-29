import 'dart:math';

import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'api.dart';
import 'data.dart';
import 'paged.dart';

/// A long list of items of which only the part around the screen is loaded.
class ItemsWindow {
  const ItemsWindow({required this.total, required this.similar, required this.pages});

  /// Rows in one page.
  static const pageSize = 60;

  final int total;

  /// The search found only similar spellings.
  final bool similar;

  /// By page number.
  final Map<int, List<ItemSummary>> pages;

  /// Null while it isn't loaded.
  ItemSummary? operator [](int index) => pages[index ~/ pageSize]?.elementAtOrNull(index % pageSize);

  /// Where an item is, if it is loaded.
  int? indexOf(String id) {
    for (final MapEntry(key: page, value: items) in pages.entries) {
      final i = items.indexWhere((item) => item.id == id);
      if (i >= 0) return page * pageSize + i;
    }
    return null;
  }
}

/// The items for one search. The list says what is on screen, and that part is loaded and refreshed.
class ItemsNotifier extends AsyncNotifier<ItemsWindow> {
  ItemsNotifier(this.query);
  final ItemsQuery query;

  static const _pageSize = ItemsWindow.pageSize;

  /// Whole pages only, so that none is taken for loaded when it is cut short.
  static const _most = maxPage ~/ _pageSize * _pageSize;

  /// Rows loaded beyond the screen on both sides, so slow scrolling never shows a gap.
  static const _margin = 30;

  /// Pages kept in memory.
  static const _kept = 10;

  int _first = 0;
  int _last = 0;

  /// Goes up with every refresh. What was asked for before is out of date.
  int _round = 0;
  final _loading = <int>{};

  int get _firstPage => max(0, _first - _margin) ~/ _pageSize;
  int get _lastPage => (_last + _margin) ~/ _pageSize;

  /// Only what is on screen, however far down that is.
  @override
  Future<ItemsWindow> build() async {
    _round++;
    _loading.clear();
    final from = _firstPage;
    final page = await _fetch(from, _lastPage);
    // The list got shorter than where the screen was.
    if (page.items.isEmpty && page.total > 0) {
      final last = (page.total - 1) ~/ _pageSize;
      return _window(last, await _fetch(last, last));
    }
    return _window(from, page);
  }

  Future<ItemPage> _fetch(int firstPage, int lastPage) {
    final q = query.toRequest();
    return ref
        .read(apiProvider)
        .items
        .listItems(
          status: q.status,
          q: q.q,
          tag: q.tag,
          minPriceCents: q.minPriceCents,
          maxPriceCents: q.maxPriceCents,
          marketplace: q.marketplace,
          minDays: q.minDays,
          maxDays: q.maxDays,
          missing: q.missing,
          pending: q.pending,
          renewable: q.renewable,
          sort: query.sort,
          offset: firstPage * _pageSize,
          limit: min((lastPage - firstPage + 1) * _pageSize, _most),
        );
  }

  ItemsWindow _window(int firstPage, ItemPage page, [Map<int, List<ItemSummary>> before = const {}]) => ItemsWindow(
    total: page.total,
    similar: page.similar,
    pages: {
      ...before,
      for (var i = 0; i < page.items.length; i += _pageSize)
        firstPage + i ~/ _pageSize: page.items.sublist(i, min(i + _pageSize, page.items.length)),
    },
  );

  /// These rows are on screen now. True when some of them, or some near them, aren't loaded.
  bool onScreen(int first, int last) {
    _first = first;
    _last = last;
    return _missing().isNotEmpty;
  }

  List<int> _missing() {
    final window = state.value;
    if (window == null || state.isLoading) return const [];
    final end = min(_lastPage, (window.total - 1) ~/ _pageSize);
    return [
      for (var page = _firstPage; page <= end; page++)
        if (!window.pages.containsKey(page) && !_loading.contains(page)) page,
    ];
  }

  /// Load what is missing on and around the screen.
  Future<void> load() async {
    final missing = _missing();
    if (missing.isEmpty) return;
    final round = _round;
    final wanted = [for (var page = missing.first; page <= missing.last; page++) page];
    _loading.addAll(wanted);
    try {
      final page = await _fetch(missing.first, missing.last);
      if (!ref.mounted || round != _round) return;
      final current = state.value!;
      // Items came or went, so the others have moved.
      if (page.total != current.total) return ref.invalidateSelf();
      final next = _window(missing.first, page, current.pages);
      final middle = (_firstPage + _lastPage) / 2;
      final far = next.pages.keys.toList()..sort((a, b) => (a - middle).abs().compareTo((b - middle).abs()));
      far.skip(_kept).forEach(next.pages.remove);
      state = AsyncData(next);
    } finally {
      if (round == _round) _loading.removeAll(wanted);
    }
  }
}

final itemsProvider = AsyncNotifierProvider.autoDispose.family<ItemsNotifier, ItemsWindow, ItemsQuery>(
  ItemsNotifier.new,
);
