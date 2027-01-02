# Host-side only. The verifier and all business containers run without Docker API access.
use strict;
use Fcntl qw(O_WRONLY O_CREAT O_EXCL);
use warnings;
use JSON::PP;
use Digest::SHA qw(sha256_hex);
use File::Temp qw(tempfile tempdir);
use File::Copy qw(copy);
use Cwd qw(abs_path);
use POSIX qw(setpgid _exit);
use Time::HiRes qw(time sleep);

my $project = 'capybara-personal';
my $label = 'dev.capybara.personal';
my @roles = qw(api worker gateway);
my @slots = map { ("store-$_-control", "store-$_-standard") } @roles;
my @base = qw(postgres valkey seaweedfs seaweedfs-s3);
my @jobs = qw(ipc-init db-roles createbuckets init);
my @services = ('web', @roles, @slots, @jobs, reverse @base);
my @data = qw(pgdata valkeydata seaweedfsdata);
my @ipc = ('pg-socket', @slots);
my @networks = qw(default frontend devices objectstore);
my @files = qw(deployment-id master-key setup-token pg runtime owner provisioner s3-access s3-secret);
my $json = JSON::PP->new->utf8->canonical;
my $deadline;
my $state;
my $child;
my $lock;
our $failure = "Check Docker Desktop, registry access and the release checkout.";
my $digest = qr/\Asha256:[a-f0-9]{64}\z/;
my $boolean = qr/\A(?:true|false)\z/;
my $uuid = qr/\A[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\z/;
my @compose = qw(compose --env-file /dev/null -p capybara-personal -f docker/compose.personal.yaml);

sub refuse { die "personal: $_[0]\n" }
sub check { refuse($failure) unless $_[0] }
sub same { $json->encode($_[0]) eq $json->encode($_[1]) }
sub names { same([sort keys %{$_[0]}], [sort @_[1..$#_]]) }
sub read_file {
    open my $fh, '<', $_[0] or refuse($failure);
    local $/;
    return scalar <$fh>;
}
sub file_json { decode_json(read_file($_[0])) }
sub write_new {
    sysopen my $fh, $_[0], O_WRONLY | O_CREAT | O_EXCL, 0600 or refuse($failure);
    print $fh $_[1] or refuse($failure);
    close $fh or refuse($failure);
}

# Capture diagnostics in an unlinked file. Bound the entire launch including pulls,
# Compose plugins and dependencies, and signal only this invocation's process group.
sub run {
    my ($limit, @cmd) = @_;
    my $left = $deadline - time;
    refuse("Startup timed out. Check Docker resources and registry access.") if $left <= 0;
    $limit = int($left)+1 if $limit > $left;
    my ($fh, $path) = tempfile(TMPDIR=>1);
    unlink $path or refuse($failure);
    $child = fork();
    defined $child or refuse($failure);
    if (!$child) {
        setpgid(0,0) or _exit(125);
        open STDOUT, '>&', $fh or _exit(126);
        open STDERR, '>', '/dev/null' or _exit(126);
        exec { $cmd[0] } @cmd or _exit(127);
    }
    # Only the child creates the group. Until then an interrupt targets its PID.
    local $SIG{ALRM} = sub { refuse("Startup timed out. Check Docker resources and registry access.") };
    alarm $limit;
    my $pid = waitpid($child,0);
    my $status = $?;
    alarm 0;
    check($pid == $child);
    undef $child;
    refuse("$failure ($cmd[0] exited " . ($status >> 8) . ", signal " . ($status & 127) . ")") if $status;
    seek $fh,0,0 or refuse($failure);
    local $/;
    my $out = <$fh> // '';
    $out =~ s/\n\z//;
    return $out;
}
sub docker { run(30,'docker',@_) }
sub inspect { decode_json(docker($_[0],'inspect',@_[1..$#_])) }
sub lines { grep length, split /\n/, $_[0] }

sub release {
    my ($arch) = @_;
    local $failure = 'Missing or invalid signed release. Use a complete matching published release checkout.';
    my $version = file_json('apps/capybara/package.json')->{version};
    check($version =~ /\A\d+\.\d+\.\d+(?:-rc\.\d+)?\z/);
    my $tmp = tempdir(DIR=>'/tmp',CLEANUP=>1);
    my $dir = "$tmp/public";
    mkdir $dir or refuse($failure);
    for my $asset (qw(personal.json personal.sigstore.json)) {
        run(40,'curl','-q','--proto','=https','--proto-redir','=https','-fsSL',
            '--max-filesize','1048576','--max-time','35','-o',"$dir/$asset",
            "https://github.com/capybara-hq/core/releases/download/v$version/$asset");
    }
    my $root = 'packages/kernel/src/packages/sigstore-trusted-root.json';
    copy($root,"$dir/root.json") or refuse($failure);
    chmod(0755,$dir) == 1 or refuse($failure);
    chmod(0444,map {"$dir/$_"} qw(personal.json personal.sigstore.json root.json)) == 3 or refuse($failure);
    my $manifest = file_json("$dir/personal.json");
    my $revision = $manifest->{revision};
    check($revision =~ /\A[a-f0-9]{40}\z/);
    # Sigstore's own v3.1.7 index. Never select the verifier through the release being checked.
    my $verifier = 'gcr.io/projectsigstore/cosign@sha256:14c59b6bf8c81a92558aef3628978860e0ca4997797cff8d1bb363d61266134d';
    run(150,'docker','run','--rm','--network','none','--read-only','--cap-drop','ALL',
        '--security-opt','no-new-privileges','--mount',"type=bind,src=$dir,dst=/proof,readonly",
        $verifier,'verify-blob','--bundle','/proof/personal.sigstore.json','--trusted-root','/proof/root.json',
        '--certificate-identity','https://github.com/capybara-hq/core/.github/workflows/release.yml@refs/heads/main',
        '--certificate-oidc-issuer','https://token.actions.githubusercontent.com',
        '--certificate-github-workflow-repository','capybara-hq/core',
        '--certificate-github-workflow-ref','refs/heads/main',
        '--certificate-github-workflow-sha',$revision,'/proof/personal.json');
    check($manifest->{version} eq $version);
    check(run(10,'git','rev-parse','HEAD') eq $revision) if -e '.git';
    my @paths = (qw(apps/capybara/package.json packages/plugin-sdk/package.json packages/kernel/package.json
        packages/kernel/bootstrap.json docker/bootstrap-preseed.json docker/personal.sh docker/personal.pl
        docker/compose.personal.yaml docker/db-roles.sql .github/workflows/release.yml), $root);
    check(names($manifest->{sources},@paths));
    for my $file (@paths) {
        check(!-l $file && sha256_hex(read_file($file)) eq $manifest->{sources}{$file});
    }
    my $preseed = file_json('docker/bootstrap-preseed.json');
    my $review = $preseed->{reviews}{personal_storage};
    check($review =~ /\Abootstrap:v1:[a-f0-9]{64}\z/ && $manifest->{review} eq $review);
    $ENV{PERSONAL_REVIEW} = $review;
    my %seen;
    check(names($manifest->{platforms},qw(amd64 arm64)));
    for my $platform (qw(amd64 arm64)) {
        my $record = $manifest->{platforms}{$platform};
        check(same($record->{identity},$preseed->{personalStorage}));
        check(names($record->{images}, @roles, qw(web personal-store)));
        for my $role (@roles, qw(web personal-store)) {
            my $hash = $record->{images}{$role};
            check($hash =~ $digest && !$seen{$hash}++);
            my $name = $role eq 'personal-store' ? 'STORE' : uc($role);
            $ENV{"PERSONAL_${name}_DIGEST"} = $hash if $platform eq $arch;
        }
    }
    return $revision;
}

# Only the six store slots belong to the initializer. In particular, @ipc also
# contains pg-socket. Compare complete model rows before indexing by destination.
sub initializer_slots {
    my ($service) = @_;
    my $rows = $service->{volumes};
    check(ref($rows) eq 'ARRAY' && @$rows == @slots);
    my %required = map {($_=>1)} @slots;
    my %slots_by_target;
    for my $row (@$rows) {
        check(ref($row) eq 'HASH' && defined $row->{source} && !ref($row->{source}));
        my $slot = $row->{source};
        check(delete $required{$slot});
        my $target = "/slots/$slot";
        check(same($row,{type=>'volume',source=>$slot,target=>$target,volume=>{}}));
        $slots_by_target{$target} = "${project}_$slot";
    }
    return %slots_by_target;
}

sub check_model {
    my ($model,$id) = @_;
    local $failure = 'Unexpected Compose configuration. Restore the published checkout.';
    my $services = $model->{services};
    check($model->{name} eq $project && names($services,@services));
    check(names($model->{volumes},@data,@ipc) && names($model->{networks},@networks));
    for my $kind (qw(volumes networks)) {
        while (my ($name,$resource) = each %{$model->{$kind}}) {
            check($resource->{name} eq "${project}_$name" && $resource->{labels}{$label} eq $id);
            check(!$resource->{external} && !$resource->{driver_opts});
        }
    }
    for my $name (@services) {
        my $s = $services->{$name};
        check($s->{labels}{$label} eq $id && $s->{image} =~ /\@sha256:[a-f0-9]{64}\z/);
        check(!$s->{privileged} && !$s->{build} && !$s->{devices} && !$s->{pid} && !$s->{volumes_from});
        check(($s->{restart}//'no') eq 'no');
        my @ports = @{$s->{ports}//[]};
        if ($name eq 'web') {
            check(@ports == 1 && $ports[0]{host_ip} eq '127.0.0.1' && $ports[0]{published} eq '3080'
                && $ports[0]{target} == 3000 && $ports[0]{protocol} eq 'tcp');
        } else { check(!@ports) }
        initializer_slots($s) if $name eq 'ipc-init';
        for my $v (@{$s->{volumes}//[]}) {
            check(defined $v->{type} && ($v->{type} eq 'volume' || ($name eq 'db-roles' && $v->{read_only}
                && abs_path($v->{source}) eq abs_path('docker/db-roles.sql') && $v->{target} eq '/db-roles.sql')));
            check($v->{target} !~ /docker\.sock/);
        }
        if ($name =~ /^store-(api|worker|gateway)-(control|standard)$/) {
            my ($role,$slot) = ($1,$2);
            check(same($s->{command},[$id,$role,$slot]) && !$s->{entrypoint});
            check(!$s->{environment} && !$s->{secrets} && !$s->{configs} && !$s->{init});
            check($s->{network_mode} eq 'none' && $s->{ipc} eq 'none' && $s->{read_only}
                && $s->{user} eq '10001:10001' && !$s->{cap_add} && same($s->{cap_drop},['ALL'])
                && same($s->{security_opt},['no-new-privileges:true']));
            check($s->{mem_limit} == 201326592 && $s->{memswap_limit} == 201326593
                && $s->{pids_limit} == 32 && $s->{cpu_period} == 10000 && $s->{cpu_quota} == 5000);
            check(same($s->{volumes},[{type=>'volume',source=>$name,target=>'/ipc',
                read_only=>JSON::PP::true,volume=>{}}]));
        }
        my $role = $name =~ /^store-/ ? 'personal-store' : $name =~ /^(init|ipc-init)$/ ? 'api' : $name;
        if ($role =~ /^(api|worker|gateway|web|personal-store)$/) {
            my $key = $role eq 'personal-store' ? 'STORE' : uc($role);
            check($s->{image} eq "ghcr.io/capybara-hq/capybara-$role" . "@" . $ENV{"PERSONAL_${key}_DIGEST"});
        }
        if ($name =~ /^(api|worker|gateway|web)$/) {
            check(!$s->{command} && !$s->{entrypoint} && !$s->{user} && !$s->{cap_add});
        }
        if ($name =~ /^(api|worker|gateway|init)$/) {
            my $env = $s->{environment};
            check(($env->{CAPYBARA_DIRECT_CHAT}//'') =~ $boolean
                && $env->{CAPYBARA_DIRECT_CHAT} eq ($ENV{CAPYBARA_DIRECT_CHAT}//'false'));
            check($env->{CAPYBARA_DEPLOYMENT__ID} eq $id && $env->{CAPYBARA_EXTENSION_HOST__PERSONAL_STORAGE} eq 'true');
            check(!grep {/ISOLATION|AUTO_APPROVE/} keys %$env);
            check(same(decode_json($env->{CAPYBARA_BOOTSTRAP__APPROVED_REVIEWS}),[$ENV{PERSONAL_REVIEW}]));
            for my $secret (@{$s->{secrets}}) {
                check($secret->{uid} == 10001 && $secret->{gid} == 10001 && $secret->{mode} eq '0400');
            }
            if ($name ne 'init') {
                my %expected = ('pg-socket'=>'/var/run/postgresql',
                    map {("store-$name-$_"=>"/run/capybara/personal-store/$_")} qw(control standard));
                for my $v (@{$s->{volumes}}) {
                    check((delete $expected{$v->{source}} // '') eq $v->{target});
                    check(!!$v->{read_only} == ($v->{source} eq 'pg-socket'));
                }
                check(!keys %expected);
            }
        }
    }
    check($model->{configs}{'personal-local-auth'}{content} eq
        "local all all scram-sha-256\nlocal replication all scram-sha-256\ninclude /var/lib/postgresql/data/pg_hba.conf\n");
}

# Compare one complete declaration form per container. Compose 5.8.1
# serializes these volumes as Binds. Compose 2.34.0 uses structured mounts
# and the Engine reports z separately from the effective RW boolean.
sub slot_mode {
    my ($host,$expected,$readonly) = @_;
    my $binds = $host->{Binds};
    my $access = $readonly ? 'ro' : 'rw';
    if (defined $binds) {
        check(!exists $host->{Mounts} && ref($binds) eq 'ARRAY' && @$binds == keys %$expected);
        my %remaining = map {(join(':',$expected->{$_},$_,$access)=>1)} keys %$expected;
        for my $bind (@$binds) {
            check(defined $bind && !ref($bind) && delete $remaining{$bind});
        }
        return $access;
    }
    check(exists $host->{Binds});
    my $rows = $host->{Mounts};
    check(ref($rows) eq 'ARRAY' && @$rows == keys %$expected);
    my %remaining = %$expected;
    for my $row (@$rows) {
        check(ref($row) eq 'HASH' && defined $row->{Target} && !ref($row->{Target}));
        my $target = $row->{Target};
        my $volume = delete $remaining{$target};
        check(defined $volume);
        my $want = {Type=>'volume',Source=>$volume,Target=>$target,VolumeOptions=>{}};
        $want->{ReadOnly} = JSON::PP::true if $readonly;
        check(same($row,$want));
    }
    return 'z';
}

# Source on a resolved volume is daemon metadata, never a declaration.
sub slot_mount {
    my %mount = %{$_[0]};
    if (exists $mount{Source}) {
        my $source = delete $mount{Source};
        check(defined $source && !ref($source) && same([$source],["$source"]) && length $source);
    }
    return \%mount;
}

sub check_slot_mounts {
    my ($name,$service,$c,$plugins) = @_;
    my $init = $name eq 'ipc-init';
    my %expected = $init ? initializer_slots($service) : ('/ipc'=>"${project}_$name");
    my $mode = slot_mode($c->{HostConfig},\%expected,!$init);
    # Only the initializer inherits the plugins volume among these services.
    # Its identity and uniqueness are checked by the common kernel path below.
    my $mounts = $c->{Mounts};
    check(ref($mounts) eq 'ARRAY' && @$mounts == (keys %expected) + ($init ? 1 : 0));
    for my $mount (@$mounts) {
        check(ref($mount) eq 'HASH' && defined $mount->{Destination} && !ref($mount->{Destination}));
        my $target = $mount->{Destination};
        next if $init && $target eq $plugins;
        my $volume = delete $expected{$target};
        check(defined $volume && same(slot_mount($mount),{Type=>'volume',Name=>$volume,
            Driver=>'local',Destination=>$target,Mode=>$mode,Propagation=>'',
            RW=>($init ? JSON::PP::true : JSON::PP::false)}));
    }
    check(!keys %expected);
}

# Compare Docker's resolved image IDs and actual mounts, not tags or Compose's
# configuration hash. The expected entrypoint and defaults come from the pinned image.
sub check_container {
    my ($model,$name,$c,$image,$seen,$direct_changed) = @_;
    local $failure = "Unexpected $name image, command, mounts or privileges. Restore the matching release.";
    my $s = $model->{services}{$name};
    my ($cfg,$host,$base) = ($c->{Config},$c->{HostConfig},$image->{Config});
    check($cfg->{Image} eq $s->{image} && $c->{Image} eq $image->{Id});
    check(!$host->{Runtime} || $host->{Runtime} eq 'runc');
    check(!@{$host->{DeviceCgroupRules}//[]} && !$host->{UTSMode} && !$host->{UsernsMode});
    check(!@{$host->{GroupAdd}//[]} && !@{$host->{Links}//[]});
    check(!@{$host->{VolumesFrom}//[]} && !$host->{Privileged} && !$host->{PublishAllPorts} && !$host->{PidMode});
    check(!@{$host->{Devices}//[]} && !@{$host->{DeviceRequests}//[]});
    check(($host->{RestartPolicy}{Name}//'no') eq 'no');
    my $entry = $s->{entrypoint} // $base->{Entrypoint} // [];
    my $cmd = $s->{command} // ($s->{entrypoint} ? [] : $base->{Cmd} // []);
    my @expected = map {my $v=$_; $v =~ s/\$\$/\$/g; $v} (@$entry,@$cmd);
    check(same([$c->{Path},@{$c->{Args}//[]}],\@expected));
    check(($cfg->{User}//'') eq ($s->{user}//$base->{User}//''));
    # Docker Engine reports either the requested or the canonical capability name.
    check(!@{$host->{CapAdd}//[]} || ($name eq 'ipc-init' &&
        (same($host->{CapAdd},['CHOWN']) || same($host->{CapAdd},['CAP_CHOWN']))));
    # The pinned kernel image declares one VOLUME inherited by both init jobs.
    my $plugins = '/var/lib/capybara/plugins';
    check_slot_mounts($name,$s,$c,$plugins) if $name eq 'ipc-init' || $name =~ /^store-/;
    my %mounts = map {($_->{target}=>$_)} @{$s->{volumes}//[]};
    my $kernel = $name =~ /^(api|worker|gateway|init|ipc-init)$/;
    if ($kernel) {
        my $role = $name =~ /^(init|ipc-init)$/ ? 'api' : $name;
        my $digest = $ENV{'PERSONAL_'.uc($role).'_DIGEST'};
        check($cfg->{Image} eq "ghcr.io/capybara-hq/capybara-$role\@$digest");
        check(exists $base->{Volumes}{$plugins} && !exists $mounts{$plugins});
        check(!grep {$_->{Target} eq $plugins} @{$host->{Mounts}//[]});
        check(!grep {/(?:^|:)\Q$plugins\E(?:$|:)/} @{$host->{Binds}//[]});
        $mounts{$plugins} = {type=>'volume',anonymous=>1};
    }
    for my $m (@{$c->{Mounts}}) {
        my $v = delete $mounts{$m->{Destination}};
        if (!$v) {
            # Some dependency images declare anonymous data volumes.
            check($name =~ /^(seaweedfs-s3|createbuckets|db-roles)$/ && $m->{Type} eq 'volume'
                && exists $base->{Volumes}{$m->{Destination}} && $m->{Name} =~ /^[0-9a-f]{64}$/);
            next;
        }
        check($v->{type} eq $m->{Type} && !!$m->{RW} != !!$v->{read_only});
        if ($v->{anonymous}) {
            check($m->{Driver} eq 'local' && $m->{Name} =~ /^[0-9a-f]{64}\z/ && !$seen->{$m->{Name}}++);
        } elsif ($m->{Type} eq 'volume') {
            check($m->{Name} eq "${project}_$v->{source}" && $m->{Driver} eq 'local');
        } else { check($m->{Source} eq $v->{source}) }
    }
    check(!keys %mounts);
    my $ports = $host->{PortBindings}//{};
    if ($name eq 'web') {
        check(same($ports,{'3000/tcp'=>[{HostIp=>'127.0.0.1', HostPort=>'3080'}]}));
    } else { check(!keys %$ports) }
    if ($name =~ /^store-/ || $name eq 'ipc-init') {
        check($host->{NetworkMode} eq 'none' && $host->{ReadonlyRootfs} && !$host->{Init});
        check(same($host->{CapDrop},['ALL']) && same($host->{SecurityOpt},['no-new-privileges:true']));
        check(!keys %{$host->{Tmpfs}//{}});
        check(same([sort @{$cfg->{Env}//[]}],[sort @{$base->{Env}//[]}]));
        if ($name =~ /^store-/) {
            check($host->{IpcMode} eq 'none' && $host->{Memory} == 201326592
                && $host->{MemorySwap} == 201326593 && $host->{PidsLimit} == 32
                && $host->{CpuPeriod} == 10000 && $host->{CpuQuota} == 5000);
            my %limits = map {($_->{Name}=>[$_->{Soft},$_->{Hard}])} @{$host->{Ulimits}};
            check(same($limits{core},[0,0]) && same($limits{nofile},[128,128]));
            check(same($cfg->{Entrypoint},['/slot']) && same($cfg->{Cmd},$s->{command}));
        }
    } else {
        my @expected_networks = map {"${project}_$_"} keys %{$s->{networks}};
        check(grep {$_ eq $host->{NetworkMode}} @expected_networks);
        check(names($c->{NetworkSettings}{Networks},@expected_networks));
        my %actual = map {split /=/,$_,2} @{$cfg->{Env}//[]};
        my %expected_env = map {split /=/,$_,2} @{$base->{Env}//[]};
        %expected_env = (%expected_env,%{$s->{environment}//{}});
        check(keys(%actual) == @{$cfg->{Env}} && keys(%actual) == keys(%expected_env));
        for my $key (keys %expected_env) {
            check(defined $actual{$key});
            next if $actual{$key} eq $expected_env{$key};
            # Only the old generation may differ. Newly created containers must match exactly.
            check($direct_changed && $name =~ /\A(?:init|api|worker|gateway)\z/
                && $key eq 'CAPYBARA_DIRECT_CHAT' && $actual{$key} =~ $boolean
                && $expected_env{$key} =~ $boolean);
            $$direct_changed = 1;
        }
        check($actual{CAPYBARA_ROLES} eq $name) if $name =~ /^(api|worker|gateway)$/;
    }
}
1;

sub inventory {
    my ($id) = @_;
    local $failure = 'Conflicting Docker resources. Restore the original private state and Docker Engine.';
    my (%containers,%volumes,%networks);
    my $filter = "label=com.docker.compose.project=$project";
    my @ids = lines(docker('ps','-aq','--no-trunc','--filter',$filter));
    if (@ids) {
        for my $c (@{inspect('container',@ids)}) {
            my $labels = $c->{Config}{Labels};
            my $service = $labels->{'com.docker.compose.service'};
            check($id && $labels->{$label} eq $id && $labels->{'com.docker.compose.project'} eq $project);
            check((grep {$_ eq $service} @services) && !$containers{$service});
            check($c->{Name} eq "/$project-$service-1" && $c->{Id} =~ /\A[0-9a-f]{64}\z/);
            $containers{$service} = $c;
        }
    }
    for my $kind (qw(volume network)) {
        my @all = $kind eq 'volume' ? (@data,@ipc) : @networks;
        my %allowed = map {("${project}_$_"=>$_)} @all;
        my %seen;
        for my $query ("name=${project}_",$filter) {
            $seen{$_}=1 for lines(docker($kind,'ls','--filter',$query,'--format','{{.Name}}'));
        }
        next unless keys %seen;
        check($id && !grep {!$allowed{$_}} keys %seen);
        for my $r (@{inspect($kind,keys %seen)}) {
            my $name = $allowed{$r->{Name}};
            my $labels = $r->{Labels};
            check($name && $labels->{$label} eq $id && $labels->{'com.docker.compose.project'} eq $project
                && $labels->{"com.docker.compose.$kind"} eq $name);
            if ($kind eq 'volume') {
                check($r->{Driver} eq 'local' && !keys %{$r->{Options}//{}});
                $volumes{$name} = $r->{CreatedAt};
            } else {
                check($r->{Driver} eq 'bridge' && !$networks{$name});
                $networks{$name}=1;
            }
        }
    }
    return (\%containers,\%volumes,\%networks);
}

sub private_path {
    my ($path,$mode) = @_;
    my @st = lstat $path;
    check(@st && $st[4] == $< && $st[2] == $mode);
    check($st[3] == 1 && $st[7] > 0) if $mode == 0100600;
}

sub fingerprint {
    my ($dir,$engine) = @_;
    return sha256_hex("$engine\n",map {read_file("$dir/$_")} @files);
}

sub existing {
    my ($dir,$engine) = @_;
    local $failure = "Missing or inconsistent private state. Restore $dir and its original Docker volumes together.";
    private_path($dir,0040700);
    private_path("$dir/$_",0100600) for @files,'fingerprint';
    check(fingerprint($dir,$engine) eq read_file("$dir/fingerprint"));
    my $id = read_file("$dir/deployment-id");
    check($id =~ $uuid);
    return $id;
}

sub provision {
    my ($id,$engine,$revision) = @_;
    local $failure = "Cannot create private files under $state. Check local permissions.";
    # Publish all private files and the recovery marker together under the launch lock.
    my $stage = File::Temp->newdir(".$project.new-XXXXXXXX",DIR=>$ENV{HOME});
    my $dir = $stage->dirname;
    private_path($dir,0040700);
    write_new("$dir/deployment-id",$id);
    write_new("$dir/master-key",run(5,qw(openssl rand -base64 32)));
    for my $key (@files[2..$#files]) {
        write_new("$dir/$key",run(5,qw(openssl rand -hex 24)));
    }
    write_new("$dir/fingerprint",fingerprint($dir,$engine));
    write_new("$dir/pending",$revision);
    private_path("$dir/pending",0100600);
    check(existing($dir,$engine) eq $id && read_file("$dir/pending") eq $revision);
    check(!-e $state && !-l $state);
    rename $dir,$state or refuse($failure);
}

# Compose copies environment-backed secrets as files, on create or on start depending
# on its version. Only these subprocesses receive the values. Never include them in
# command arguments or the model.
sub compose_private {
    my ($limit,@args) = @_;
    local %ENV = %ENV;
    my %names = (pg=>'PG', runtime=>'RUNTIME', owner=>'OWNER', provisioner=>'PROVISIONER',
        'master-key'=>'MASTER','setup-token'=>'TOKEN','s3-access'=>'ACCESS','s3-secret'=>'SECRET');
    for my $file (keys %names) {
        $ENV{"PERSONAL_$names{$file}"} = read_file("$state/$file");
    }
    for my $role (qw(owner runtime provisioner)) {
        my $key = 'PERSONAL_'.uc($role);
        $ENV{$key.'_URL'} = "postgres://capybara_$role:$ENV{$key}\@postgres:5432/capybara";
    }
    $ENV{PERSONAL_S3_JSON} = encode_json({identities=>[{name=>'capybara',
        credentials=>[{accessKey=>$ENV{PERSONAL_ACCESS},secretKey=>$ENV{PERSONAL_SECRET}}],
        actions=>[qw(Admin Read List Tagging Write)]}]});
    return run($limit,'docker',@compose,@args);
}

sub create_project {
    local $failure = 'Creation failed. Check Docker resources, registry access and port 3080.';
    compose_private(600,'create','--pull','always','--no-build');
}

sub check_project {
    my ($model,$containers,$volumes,$networks,$complete) = @_;
    local $failure = 'Missing services or inconsistent images, volumes or networks. Restore the matching project.';
    if ($complete) {
        check(names($containers,@services) && names($volumes,@data,@ipc) && names($networks,@networks));
    }
    my (%images,%seen);
    my $direct_changed = 0;
    for my $name (keys %$containers) {
        # Even on partial recovery the slot must own a volume verified by inventory.
        check(defined $volumes->{$name}) if $name =~ /^store-/;
        check(!grep {!defined $volumes->{$_}} @slots) if $name eq 'ipc-init';
        my $image = $model->{services}{$name}{image};
        $images{$image} //= inspect('image',$image)->[0];
        check_container($model,$name,$containers->{$name},$images{$image},\%seen,
            $complete ? undef : \$direct_changed);
    }
    if ($direct_changed && grep {$_->{State}{Running}} values %$containers) {
        refuse('Run ./docker/personal.sh stop before changing CAPYBARA_DIRECT_CHAT.');
    }
}

sub stop_group {
    my ($containers,@names) = @_;
    my @ids = map {$containers->{$_}{Id}} grep {exists $containers->{$_}} @names;
    run(60,'docker','stop','-t','40',@ids) if @ids;
}
sub stop_project {
    my ($containers) = @_;
    stop_group($containers,'web',@roles);
    stop_group($containers,@slots);
    stop_group($containers,@jobs,reverse @base);
}

# Always replace the complete IPC generation after stopping all old peers.
# Removing by immutable container ID precedes removing the matching private volumes.
sub retire {
    my ($containers,$volumes) = @_;
    local $failure = 'Could not prove old slot removal. Keep the state and check local Docker resources.';
    stop_project($containers);
    my @ids = map {$_->{Id}} values %$containers;
    docker('container','rm','-v',@ids) if @ids;
    my ($left,$current) = inventory($ENV{PERSONAL_ID});
    check(!keys %$left && same($current,$volumes));
    for my $name (@ipc) {
        docker('volume','rm',"${project}_$name") if exists $volumes->{$name};
    }
}

sub wait_for {
    my ($containers,@names) = @_;
    my @ids = map {$containers->{$_}{Id}} @names;
    while (1) {
        my $pending=0;
        for my $c (@{inspect('container',@ids)}) {
            my $status = $c->{State};
            my $health = $status->{Health}{Status} // '';
            check($status->{Running} && ($health eq 'starting' || $health eq 'healthy'));
            $pending++ if $health ne 'healthy';
        }
        return unless $pending;
        sleep 0.25;
    }
}

sub start_group {
    my ($containers,@names) = @_;
    # Without --no-deps Compose would run completed jobs such as ipc-init again.
    compose_private(60,qw(up -d --no-deps --no-recreate --no-build --pull never),@names);
    # Compose selects by name. Require that it started the inspected containers.
    for my $c (@{inspect('container',map {$containers->{$_}{Id}} @names)}) {
        check($c->{State}{Status} ne 'created');
    }
}

sub job {
    my ($containers,$name) = @_;
    local $failure = "The $name job failed. Check local resources and the matching release.";
    start_group($containers,$name);
    check(run(300,'docker','wait',$containers->{$name}{Id}) eq '0');
}

sub ready {
    my ($containers) = @_;
    wait_for($containers,@roles,'web');
    for my $role (@roles) {
        docker('exec',$containers->{$role}{Id},'sh','-ec',q{
            for file in /run/secrets/*; do
                test ! -L "$file" && test -s "$file" && test "$(stat -c %u:%g:%a "$file")" = 10001:10001:400 || exit 1
            done
        });
    }
    for my $slot (@{inspect('container',map {$containers->{$_}{Id}} @slots)}) {
        check($slot->{State}{Running});
    }
    run(12,qw(curl -q --noproxy * -fsS --max-time 10 -o /dev/null http://127.0.0.1:3080/setup));
}

sub activate {
    my ($containers) = @_;
    local $failure = 'A service is unhealthy. Check Docker memory, disk space and service status.';
    start_group($containers,qw(postgres valkey seaweedfs));
    wait_for($containers,qw(postgres valkey seaweedfs));
    # Prove both sides on the real Unix socket, including on an existing cluster.
    docker('exec',$containers->{postgres}{Id},'sh','-ec',q{
        export PGHOST=/var/run/postgresql PGUSER=capybara PGDATABASE=capybara PGPASSFILE=/dev/null
        unset PGPASSWORD
        if psql -X -w -Atqc 'select 1' >/dev/null 2>&1; then exit 1; fi
        export PGREQUIREAUTH=scram-sha-256
        PGPASSWORD=$(cat /run/secrets/pg)
        export PGPASSWORD
        test "$(psql -X -w -Atqc 'select 1')" = 1
    });
    start_group($containers,'seaweedfs-s3');
    wait_for($containers,'seaweedfs-s3');
    job($containers,$_) for qw(db-roles createbuckets init ipc-init);
    start_group($containers,@slots);
    for my $slot (@{inspect('container',map {$containers->{$_}{Id}} @slots)}) {
        check($slot->{State}{Running});
    }
    start_group($containers,@roles);
    wait_for($containers,@roles);
    local $failure = 'Web setup is not ready. Check Docker port forwarding and free 127.0.0.1:3080.';
    start_group($containers,'web');
    ready($containers);
}

my $owned;
sub main {
    umask 0077;
    refuse('Usage: ./docker/personal.sh [stop]') if @ARGV && (@ARGV != 1 || $ARGV[0] ne 'stop');
    my $timeout = $ENV{PERSONAL_START_TIMEOUT} // 600;
    refuse('Use a PERSONAL_START_TIMEOUT of 1 to 600 seconds.')
        unless $timeout =~ /\A[1-9][0-9]{0,2}\z/ && $timeout <= 600;
    $deadline=time+$timeout;
    my $home=$ENV{HOME};
    check(defined $home && $home =~ m{^/});
    $state="$home/.$project";
    $failure = 'Select a local Docker Desktop or default Unix socket. Remote Docker is refused.';
    my $endpoint = $ENV{DOCKER_CONTEXT} || !$ENV{DOCKER_HOST}
        ? run(10,'docker','context','inspect','--format','{{.Endpoints.docker.Host}}') : $ENV{DOCKER_HOST};
    check($endpoint eq 'unix:///var/run/docker.sock' || $endpoint eq "unix://$home/.docker/run/docker.sock");
    delete @ENV{grep {/^(COMPOSE_|PERSONAL_|DOCKER_(CONTEXT|TLS|CERT_PATH|DEFAULT_PLATFORM))/} keys %ENV};
    $ENV{DOCKER_HOST}=$endpoint;
    $ENV{COMPOSE_DISABLE_ENV_FILE}=1;
    $failure = 'Start Docker Desktop and select the original local Engine.';
    my $engine=docker('info','--format','{{.ID}}');
    check(length $engine);
    mkdir "$state.lock" or refuse("Another launch may be active. Check $state.lock.");
    $lock="$state.lock";
    my $id = (-e $state || -l $state) ? existing($state,$engine) : undef;
    my ($containers,$volumes,$networks)=inventory($id);
    if (@ARGV) {
        check($id);
        stop_project($containers);
        print "Stopped. Run ./docker/personal.sh to resume.\n";
        return;
    }
    refuse('Set CAPYBARA_DIRECT_CHAT to true or false.')
        unless ($ENV{CAPYBARA_DIRECT_CHAT}//'false') =~ $boolean;
    docker('compose','version');
    my $arch=docker('info','--format','{{.OSType}}/{{.Architecture}}');
    check($arch =~ m{^linux/(amd64|x86_64|aarch64|arm64)$});
    my $revision=release($arch =~ m{/(arm64|aarch64)$} ? 'arm64' : 'amd64');
    $failure='Invalid deployment identity or personal release. Restore matching private state.';
    my $fresh=!defined $id;
    $id //= lc run(5,'uuidgen');
    check($id =~ $uuid);
    $ENV{PERSONAL_ID}=$id;
    my $model=decode_json(docker(@compose,'config','--format','json'));
    check_model($model,$id);
    check_project($model,$containers,$volumes,$networks,0);
    my $stamp="$state/started";
    my $pending="$state/pending";
    if (-e $stamp || -l $stamp) {
        private_path($stamp,0100600);
        my $saved=file_json($stamp);
        check($saved->{revision} eq $revision);
        for my $name (@data) {
            check(defined $volumes->{$name} && $volumes->{$name} eq $saved->{data}{$name});
        }
    } elsif (!$fresh) {
        private_path($pending,0100600);
        check(read_file($pending) eq $revision);
    }
    provision($id,$engine,$revision) if $fresh;
    print "Starting personal mode. The required store runs separately. Full access trusts an extension with this whole deployment.\n";
    my @live=grep {exists $containers->{$_} && $containers->{$_}{State}{Running}} ('web',@roles,@slots,@base);
    if (@live == 1 + @roles + @slots + @base && -e $stamp) {
        check_project($model,$containers,$volumes,$networks,1);
        ready($containers);
    } else {
        retire($containers,$volumes) if keys %$containers || keys %$volumes;
        create_project();
        ($containers,$volumes,$networks)=inventory($id);
        check_project($model,$containers,$volumes,$networks,1);
        my $record={revision=>$revision,data=>{map {($_=>$volumes->{$_})} @data}};
        if (-e $stamp) {
            check(same(file_json($stamp),$record));
        } else {
            my ($fh,$tmp) = tempfile('started-XXXXXXXX',DIR=>$state);
            print $fh encode_json($record) or refuse($failure);
            close $fh or refuse($failure);
            rename $tmp,$stamp or refuse($failure);
            unlink $pending or refuse($failure);
        }
        # Only these inspected, newly created IDs are eligible for rollback.
        $owned=$containers;
        activate($containers);
    }
    print "Open http://127.0.0.1:3080/setup\n";
    print "First setup only: enter the token from $state/setup-token privately.\n";
    print "Follow README Quickstart to review model-fake and send echo:hello. No device is required.\n";
    print "Stop with ./docker/personal.sh stop\n";
}

unless (caller) {
    $SIG{$_}=sub {refuse('Interrupted. Check Docker resources and retry.')} for qw(INT TERM HUP);
    my $ok=eval {main();1};
    my $err=$@;
    alarm 0;
    if (!$ok) {
        $SIG{$_}='IGNORE' for qw(INT TERM HUP);
        if ($child) {
            kill 'KILL', -$child or kill 'KILL', $child;
            waitpid($child,0);
            undef $child;
        }
        if ($owned) {
            $deadline=time+190;
            eval {stop_project($owned);1} or warn "Rollback incomplete. Run ./docker/personal.sh stop.\n";
        }
        warn $err =~ /\Apersonal: [^\n]+\n\z/ ? $err : "personal: Invalid deployment metadata. Restore the matching release.\n";
    }
    rmdir $lock if $lock;
    exit($ok ? 0 : 1);
}
1;
