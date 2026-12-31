<?php
// takes memory without ever giving any back
$phpRunnerHungry = [];
while (true) {
  $phpRunnerHungry[] = str_repeat('x', 1048576);
}
