# Benchmark summary

Generated 2026-12-06T04:02:46.714Z. Max RPS = highest confirmed constant arrival rate with p95 < 500 ms, p99 < 1 s, errors < 1 %, dropped < 1 %.

## mixed

| lang | max RPS | achieved | p50 ms | p95 ms | p99 ms | errors | app CPU avg / max % | app mem avg / max MiB | postgres CPU avg % | image | startup ms | idle mem MiB |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| bun | 6480 | 6448 | 0.8 | 100.9 | 216.6 | 0.00% | 61 / 78 | 112 / 123 | 244 | 338 MB | 140 | 60 |
| rust | 5832 | 5804 | 0.6 | 125.2 | 187.9 | 0.00% | 37 / 43 | 31 / 54 | 233 | 54 MB | 154 | 19 |
| java | 5500 | 5494 | 0.7 | 16.2 | 86.8 | 0.00% | 97 / 125 | 402 / 448 | 200 | 570 MB | 2353 | 564 |
| csharp | 5248 | 5209 | 0.7 | 8.0 | 268.2 | 0.00% | 129 / 137 | 124 / 207 | 222 | 211 MB | 588 | 129 |
| go | 4592 | 4585 | 0.6 | 2.1 | 91.3 | 0.00% | 54 / 68 | 193 / 221 | 172 | 24 MB | 39 | 19 |

<details><summary>mixed: per-endpoint p95 (ms) at max RPS</summary>

| endpoint | bun | rust | java | csharp | go |
|---|---:|---:|---:|---:|---:|
| conversations | 107.1 | 131.5 | 23.9 | 11.1 | 1.3 |
| create_comment | 77.4 | 137.8 | 29.1 | 24.0 | 5.2 |
| create_post | 177.3 | 139.0 | 32.0 | 24.3 | 4.6 |
| follow | 90.7 | 130.5 | 23.4 | 18.2 | 3.4 |
| get_post | 110.1 | 128.8 | 20.2 | 14.3 | 1.0 |
| get_user | 44.5 | 70.4 | 4.1 | 2.1 | 0.8 |
| global_feed | 112.4 | 131.9 | 22.9 | 12.7 | 2.0 |
| hashtag_posts | 109.7 | 131.4 | 23.9 | 22.2 | 3.2 |
| home_feed | 108.7 | 130.9 | 22.4 | 14.4 | 2.0 |
| identicon | 111.5 | 128.9 | 18.1 | 8.6 | 1.4 |
| like_unlike | 85.4 | 134.0 | 26.5 | 16.6 | 3.5 |
| notifications | 111.2 | 129.2 | 21.8 | 14.8 | 0.9 |
| post_comments | 108.4 | 129.4 | 20.8 | 12.1 | 0.9 |
| search_posts | 109.5 | 130.8 | 21.5 | 14.4 | 2.3 |
| send_message | 114.2 | 134.1 | 32.2 | 28.7 | 4.0 |
| suggestions | 122.3 | 137.5 | 25.3 | 14.7 | 3.2 |
| trending_hashtags | 2.2 | 0.9 | 2.1 | 1.2 | 0.6 |
| trending_posts | 5.2 | 1.3 | 2.2 | 1.4 | 0.6 |
| unread_count | 106.0 | 126.5 | 20.7 | 12.8 | 0.8 |
| user_posts | 108.8 | 128.5 | 22.1 | 12.5 | 1.1 |
| user_stats | 157.1 | 114.1 | 11.7 | 4.0 | 1.6 |

</details>

## cached

| lang | max RPS | achieved | p50 ms | p95 ms | p99 ms | errors | app CPU avg / max % | app mem avg / max MiB | postgres CPU avg % | image | startup ms | idle mem MiB |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| bun | 30000 | 29862 | 0.2 | 14.2 | 31.2 | 0.00% | 95 / 107 | 76 / 83 | 5 | 338 MB | 163 | 61 |
| rust | 30000 | 29793 | 0.2 | 14.9 | 32.0 | 0.00% | 99 / 109 | 39 / 50 | 3 | 54 MB | 170 | 19 |
| go | 27000 | 26886 | 0.2 | 14.6 | 32.8 | 0.00% | 129 / 144 | 103 / 125 | 2 | 24 MB | 38 | 20 |
| csharp | 22000 | 21946 | 0.3 | 18.7 | 25.5 | 0.00% | 200 / 203 | 154 / 216 | 2 | 211 MB | 691 | 129 |
| java | 20000 | 19968 | 0.3 | 3.0 | 11.9 | 0.00% | 193 / 200 | 399 / 808 | 3 | 570 MB | 2368 | 571 |

<details><summary>cached: per-endpoint p95 (ms) at max RPS</summary>

| endpoint | bun | rust | go | csharp | java |
|---|---:|---:|---:|---:|---:|
| get_user | 13.9 | 14.6 | 14.3 | 18.5 | 2.9 |
| leaderboard | 14.0 | 14.8 | 14.2 | 18.6 | 3.0 |
| trending_hashtags | 14.5 | 15.2 | 15.1 | 18.8 | 3.1 |
| trending_posts | 15.2 | 16.0 | 15.6 | 19.1 | 3.4 |
| user_stats | 14.0 | 14.7 | 14.3 | 18.6 | 3.0 |

</details>

## cpu

| lang | max RPS | achieved | p50 ms | p95 ms | p99 ms | errors | app CPU avg / max % | app mem avg / max MiB | postgres CPU avg % | image | startup ms | idle mem MiB |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| rust | 1440 | 1434 | 0.7 | 96.2 | 644.3 | 0.00% | 168 / 195 | 215 / 424 | 16 | 54 MB | 146 | 19 |
| csharp | 1300 | 1298 | 28.4 | 286.0 | 475.3 | 0.00% | 198 / 203 | 233 / 279 | 19 | 211 MB | 697 | 130 |
| bun | 810 | 809 | 1.2 | 44.7 | 262.4 | 0.01% | 154 / 204 | 309 / 338 | 10 | 338 MB | 150 | 148 |
| java | 600 | 599 | 16.3 | 293.3 | 489.7 | 0.00% | 194 / 203 | 459 / 561 | 8 | 570 MB | 2233 | 567 |
| go | 550 | 549 | 22.3 | 100.7 | 154.1 | 0.00% | 186 / 194 | 99 / 128 | 7 | 24 MB | 29 | 22 |

<details><summary>cpu: per-endpoint p95 (ms) at max RPS</summary>

| endpoint | rust | csharp | bun | java | go |
|---|---:|---:|---:|---:|---:|
| activity_png | 2.2 | 53.0 | 29.7 | 57.2 | 60.4 |
| avatar_upload | 468.6 | 449.3 | 201.9 | 445.4 | 138.1 |
| export_pdf | 2.2 | 58.7 | 11.2 | 94.1 | 60.9 |
| identicon | 1.7 | 51.2 | 28.4 | 49.6 | 44.1 |
| media_upload | 481.9 | 445.5 | 203.0 | 447.1 | 141.7 |

</details>

App CPU % is docker stats (200 % = both vCPUs). If postgres CPU is near its 300 % limit while the app is below 200 %, the database was the bottleneck.
