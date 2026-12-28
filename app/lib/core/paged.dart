import 'dart:math';

import 'package:flutter_riverpod/flutter_riverpod.dart';

/// The most the server sends at once.
const maxPage = 500;

/// A list that loads page by page. [P] is what the server sends: some rows and how many there are.
abstract class PagedNotifier<P> extends AsyncNotifier<P> {
  static const pageSize = 60;
  int _loaded = pageSize;
  bool _loadingMore = false;

  Future<P> fetch(int offset, int limit);

  /// [page] with the rows of [next] it doesn't have yet.
  P join(P page, P next);
  int length(P page);
  int total(P page);

  /// A refresh reloads everything already on screen, so scrolling back doesn't lose its place.
  @override
  Future<P> build() async {
    final wanted = max(_loaded, pageSize);
    var page = await fetch(0, min(wanted, maxPage));
    while (ref.mounted && length(page) < min(wanted, total(page))) {
      final before = length(page);
      page = join(page, await fetch(before, min(wanted - before, maxPage)));
      if (length(page) == before) break;
    }
    return page;
  }

  Future<void> loadMore() async {
    final current = state.value;
    if (_loadingMore || state.isLoading || current == null || length(current) >= total(current)) return;
    _loadingMore = true;
    try {
      final next = await fetch(length(current), pageSize);
      // Refreshed in the meantime: that is newer.
      if (!ref.mounted || !identical(state.value, current)) return;
      final page = join(current, next);
      // Only rows that are here already: that many came in at the top.
      if (length(page) == length(current)) return ref.invalidateSelf();
      _loaded = length(page);
      state = AsyncData(page);
    } finally {
      _loadingMore = false;
    }
  }
}

/// The newest of something, and whether there may be older ones.
typedef Recent<T> = ({List<T> rows, bool more});

/// A list with the newest first that others keep adding to.
abstract class RecentNotifier<T> extends PagedNotifier<Recent<T>> {
  Future<List<T>> fetchRows(int offset, int limit);
  String idOf(T row);
  DateTime createdOf(T row);

  @override
  Future<Recent<T>> fetch(int offset, int limit) async {
    final rows = await fetchRows(offset, limit);
    return (rows: rows, more: rows.length == limit);
  }

  /// What came in since moves everything down, so the next page starts with some that are here.
  @override
  Recent<T> join(Recent<T> page, Recent<T> next) {
    final known = {for (final row in page.rows) idOf(row)};
    return (
      rows: [
        ...page.rows,
        for (final row in next.rows)
          if (!known.contains(idOf(row))) row,
      ],
      more: next.more,
    );
  }

  @override
  int length(Recent<T> page) => page.rows.length;
  @override
  int total(Recent<T> page) => page.rows.length + (page.more ? 1 : 0);

  /// Look for news without loading everything again: only the first page, however far down someone is.
  Future<void> poll() async {
    final before = state.value;
    if (before == null || state.hasError) return ref.invalidateSelf();
    if (state.isLoading || _loadingMore) return;
    final Recent<T> top;
    try {
      top = await fetch(0, PagedNotifier.pageSize);
    } catch (_) {
      // The next look may work.
      return;
    }
    if (!ref.mounted || !identical(state.value, before)) return;
    if (!top.more) {
      _loaded = top.rows.length;
      state = AsyncData(top);
      return;
    }
    final known = {for (final row in top.rows) idOf(row)};
    final since = createdOf(top.rows.last);
    final older = [
      for (final row in before.rows)
        if (!known.contains(idOf(row)) && !createdOf(row).isAfter(since)) row,
    ];
    final page = (rows: [...top.rows, ...older], more: older.isEmpty || before.more);
    _loaded = page.rows.length;
    state = AsyncData(page);
  }
}
